import { idName } from './ids';
import type { NetatmoAdapter } from './types';

/**
 * Keeps the pictures of doorbell and camera events in the ioBroker file storage.
 *
 * Netatmo only sends links that expire after a few hours (#312), so the picture is downloaded right when the
 * event arrives. Per device and event type the newest picture always has the same file name (and link); with
 * more than one picture to keep, older ones get the time in the file name and the oldest are deleted.
 */

const MAX_PICTURES = 50;
const MAX_BYTES = 5 * 1024 * 1024;
const DOWNLOAD_TIMEOUT = 30000;
// Netatmo sometimes sends the event before the picture is uploaded (seen with missed_call): try once more later
const NOT_FOUND_RETRY_DELAY = 30000;

/**
 * @param ms time in milliseconds
 * @returns local time as YYYYMMDD-HHMMSS
 */
export function fileTime(ms: number): string {
    const d = new Date(ms);
    const p = (n: number): string => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * @param name part of an object id or file name
 * @returns name with only letters, digits, dash and underscore
 */
export function safeName(name: string): string {
    return String(name).replace(/[^A-Za-z0-9_-]/g, '_');
}

/** Stored picture in the list state */
export interface PictureEntry {
    time: string;
    url: string;
}

/** Stores the pictures of doorbell and camera events */
export class PictureStore {
    private readonly adapter: ioBroker.Adapter;
    /** number of pictures to keep per device and event type, 0 = off */
    readonly keep: number;
    private metaReady: Promise<unknown> | null = null;
    /** one save at a time per device and type, so rotation never runs twice in parallel */
    private readonly queues = new Map<string, Promise<void>>();

    /**
     * @param adapter adapter instance
     * @param keep number of pictures to keep per device and event type, 0 = off
     */
    constructor(adapter: NetatmoAdapter | ioBroker.Adapter, keep: number | string | null | undefined) {
        this.adapter = adapter;
        const n = Math.round(Number(keep));
        this.keep = Number.isFinite(n) ? Math.min(Math.max(n, 0), MAX_PICTURES) : 1;
    }

    /** @returns true when pictures are stored */
    get enabled(): boolean {
        return this.keep > 0;
    }

    /**
     * Downloads the picture of an event and stores it. Never throws; failures are logged.
     *
     * @param devicePath object path of the device without trailing dot, e.g. "<home>.<device>"
     * @param kind event type, e.g. "incoming_call" or "human"
     * @param url picture link sent by Netatmo
     */
    save(devicePath: string, kind: string, url: string | null | undefined): Promise<void> {
        if (!this.enabled || !url || typeof url !== 'string' || !/^https:\/\//.test(url)) {
            return Promise.resolve();
        }
        const key = `${devicePath}.${kind}`;
        const previous = this.queues.get(key) || Promise.resolve();
        const next = previous
            .then(() => this._save(devicePath, safeName(kind), url))
            .catch(err => {
                const text = `Cannot store the picture of ${key}: ${err.message}`;
                // 403/404 = Netatmo has no picture for this event (expired link, camera offline); nothing the user can fix
                /^HTTP 40[34]$/.test(err.message) ? this.adapter.log.info(text) : this.adapter.log.warn(text);
            });
        this.queues.set(key, next);
        void next.then(() => this.queues.get(key) === next && this.queues.delete(key));
        return next;
    }

    /**
     * @param devicePath object path of the device
     * @param kind sanitized event type
     * @param url picture link
     */
    private async _save(devicePath: string, kind: string, url: string): Promise<void> {
        await this._ensureMeta();
        let data: Buffer;
        try {
            data = await this._download(url);
        } catch (err) {
            if (err.message !== 'HTTP 404') {
                throw err;
            }
            await this.adapter.delay(NOT_FOUND_RETRY_DELAY);
            data = await this._download(url);
        }
        const ns = this.adapter.namespace;
        const folder = devicePath.split('.').map(safeName).join('/');
        const now = Date.now();
        const latestFile = `${folder}/${kind}.jpg`;

        await this.adapter.writeFileAsync(ns, latestFile, data);

        const channel = `${devicePath}.pictures`;
        await this._ensureObjects(channel, kind);
        const latestLink = `/${ns}/${latestFile}?ts=${now}`;
        await this.adapter.setStateAsync(`${channel}.${idName(kind)}`, { val: latestLink, ack: true });
        await this.adapter.setStateAsync(`${channel}.last`, { val: latestLink, ack: true });

        if (this.keep > 1) {
            await this.adapter.writeFileAsync(ns, `${folder}/${kind}_${fileTime(now)}.jpg`, data);
            const list = await this._rotate(folder, kind, this.keep);
            await this.adapter.setStateAsync(`${channel}.${idName(kind)}List`, {
                val: JSON.stringify(list),
                ack: true,
            });
        } else {
            // the number was lowered to 1: remove the older pictures of a former setting
            await this._rotate(folder, kind, 0);
        }
        this.adapter.log.debug(`Picture ${latestFile} stored (${data.length} bytes)`);
    }

    /**
     * Deletes the oldest pictures of a type above the number to keep.
     *
     * @param folder file folder of the device
     * @param kind sanitized event type
     * @param keep number of pictures with time in the name to keep
     * @returns kept pictures, newest first
     */
    private async _rotate(folder: string, kind: string, keep: number): Promise<PictureEntry[]> {
        const ns = this.adapter.namespace;
        const pattern = new RegExp(`^${kind}_(\\d{8}-\\d{6})\\.jpg$`);
        let entries: ioBroker.ReadDirResult[] = [];
        try {
            entries = await this.adapter.readDirAsync(ns, folder);
        } catch {
            return [];
        }
        const files = entries
            .map(e => e.file)
            .filter(f => pattern.test(f))
            .sort()
            .reverse();
        for (const old of files.slice(keep)) {
            try {
                await this.adapter.delFileAsync(ns, `${folder}/${old}`);
            } catch (err) {
                this.adapter.log.debug(`Cannot delete ${folder}/${old}: ${err.message}`);
            }
        }
        return files.slice(0, keep).map(f => {
            const t = f.match(pattern)![1];
            return {
                time: `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)} ${t.slice(9, 11)}:${t.slice(11, 13)}:${t.slice(13, 15)}`,
                url: `/${ns}/${folder}/${f}`,
            };
        });
    }

    /**
     * @param url picture link
     * @returns picture data
     */
    private async _download(url: string): Promise<Buffer> {
        const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT) });
        if (!res.ok) {
            // an expired or unreachable link (camera offline) answers 403/404
            throw new Error(`HTTP ${res.status}`);
        }
        const type = res.headers.get('content-type') || '';
        if (type && !type.startsWith('image/')) {
            throw new Error(`no picture (${type})`);
        }
        const length = Number(res.headers.get('content-length') || 0);
        if (length > MAX_BYTES) {
            throw new Error(`picture too large (${length} bytes)`);
        }
        const data = Buffer.from(await res.arrayBuffer());
        if (data.length > MAX_BYTES) {
            throw new Error(`picture too large (${data.length} bytes)`);
        }
        return data;
    }

    /**
     * Deletes all stored pictures of this instance and empties the picture states.
     * Waits for running downloads first, so no file is written right after the cleanup.
     *
     * @returns number of deleted files
     */
    async clear(): Promise<number> {
        await Promise.all([...this.queues.values()]);
        const ns = this.adapter.namespace;
        let deleted = 0;
        const walk = async (dir: string): Promise<void> => {
            let entries: ioBroker.ReadDirResult[] = [];
            try {
                entries = await this.adapter.readDirAsync(ns, dir);
            } catch {
                // no files stored yet
                return;
            }
            for (const entry of entries) {
                const path = dir ? `${dir}/${entry.file}` : entry.file;
                if (entry.isDir) {
                    await walk(path);
                } else if (/\.jpg$/.test(entry.file)) {
                    await this.adapter.delFileAsync(ns, path);
                    deleted++;
                }
            }
        };
        await walk('');
        const states = await this.adapter.getStatesAsync('*.pictures.*');
        for (const id of Object.keys(states || {})) {
            await this.adapter.setStateAsync(id, { val: null, ack: true });
        }
        this.adapter.log.info(`${deleted} stored pictures deleted`);
        return deleted;
    }

    /** Creates the meta object that holds the files of this instance. */
    private _ensureMeta(): Promise<unknown> {
        if (!this.metaReady) {
            this.metaReady = this.adapter
                .setObjectNotExistsAsync(this.adapter.namespace, {
                    type: 'meta',
                    common: { name: 'Netatmo pictures', type: 'meta.user' },
                    native: {},
                })
                .catch(err => {
                    this.metaReady = null;
                    throw err;
                });
        }
        return this.metaReady;
    }

    /**
     * @param channel id of the pictures channel
     * @param kind sanitized event type
     */
    private async _ensureObjects(channel: string, kind: string): Promise<void> {
        await this.adapter.setObjectNotExistsAsync(channel, {
            type: 'channel',
            common: { name: 'Stored pictures' },
            native: {},
        });
        await this.adapter.setObjectNotExistsAsync(`${channel}.last`, {
            type: 'state',
            common: {
                name: 'Newest stored picture',
                type: 'string',
                role: 'url.cam',
                read: true,
                write: false,
            },
            native: {},
        });
        await this.adapter.setObjectNotExistsAsync(`${channel}.${idName(kind)}`, {
            type: 'state',
            common: {
                name: `Newest stored picture (${kind})`,
                type: 'string',
                role: 'url.cam',
                read: true,
                write: false,
            },
            native: {},
        });
        if (this.keep > 1) {
            await this.adapter.setObjectNotExistsAsync(`${channel}.${idName(kind)}List`, {
                type: 'state',
                common: {
                    name: `Stored pictures (${kind}), newest first`,
                    type: 'string',
                    role: 'json',
                    read: true,
                    write: false,
                },
                native: {},
            });
        }
    }
}
