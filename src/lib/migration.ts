import { idPath, REMOVED_IDS } from './ids';
import { toMs } from './polledEvents';

/**
 * Moves objects created before 5.0.0 to the new ids (camelCase) and converts dates from text to
 * timestamps. The last value and the settings of history/logging adapters (common.custom) are
 * taken over, so logging continues under the new id. Old objects are deleted afterwards.
 * Runs at every start, but only does something while old objects exist.
 *
 * @param adapter adapter instance
 */
export async function migrateObjects(adapter: ioBroker.Adapter): Promise<void> {
    const prefix = `${adapter.namespace}.`;
    // getForeignObjects() only returns states unless a type is given
    const objects: Record<string, ioBroker.Object> = {};
    for (const type of ['state', 'channel', 'folder', 'device'] as const) {
        Object.assign(objects, await adapter.getForeignObjectsAsync(`${prefix}*`, type));
    }
    const renames: [string, string][] = [];
    const removes: string[] = [];
    const dates: string[] = [];
    for (const [id, obj] of Object.entries(objects)) {
        if (!obj) {
            continue;
        }
        const rel = id.substring(prefix.length);
        const last = rel.split('.').pop() || '';
        if (REMOVED_IDS.includes(last)) {
            removes.push(id);
            continue;
        }
        const newRel = idPath(rel);
        if (newRel !== rel) {
            renames.push([id, prefix + newRel]);
        } else if (isTextDate(obj)) {
            dates.push(id);
        }
    }
    if (!renames.length && !removes.length && !dates.length) {
        return;
    }
    adapter.log.info(
        `Version 5: moving ${renames.length} objects to the new ids, converting ${dates.length} dates, removing ${removes.length} unused objects`,
    );

    for (const [oldId, newId] of renames) {
        const obj = objects[oldId];
        try {
            const existing = await adapter.getForeignObjectAsync(newId);
            const common = { ...obj.common } as ioBroker.StateCommon;
            if (isTextDate(obj)) {
                common.type = 'number';
            }
            if (!existing) {
                await adapter.setForeignObjectAsync(newId, { ...obj, _id: newId, common } as ioBroker.Object);
            } else if (obj.common.custom && !existing.common.custom) {
                await adapter.extendForeignObjectAsync(newId, { common: { custom: obj.common.custom } });
            }
            if (obj.type === 'state') {
                await copyState(adapter, oldId, newId, isTextDate(obj));
            }
        } catch (err) {
            adapter.log.warn(`Cannot move ${oldId} to ${newId}: ${err.message}`);
        }
    }
    for (const id of dates) {
        try {
            await adapter.extendForeignObjectAsync(id, { common: { type: 'number' } });
            await copyState(adapter, id, id, true);
        } catch (err) {
            adapter.log.warn(`Cannot convert ${id}: ${err.message}`);
        }
    }
    // children first, so no channel or folder stays behind
    const deletes = renames
        .map(r => r[0])
        .concat(removes)
        .sort((a, b) => b.split('.').length - a.split('.').length);
    for (const id of deletes) {
        try {
            await adapter.delForeignObjectAsync(id);
        } catch (err) {
            adapter.log.warn(`Cannot delete ${id}: ${err.message}`);
        }
    }
    adapter.log.info('Version 5: objects updated. Please adjust scripts, vis and aliases to the new ids (see README).');
}

/**
 * @param obj object
 * @returns true for a date state that still stores text (before 5.0.0)
 */
function isTextDate(obj: ioBroker.Object): boolean {
    return obj.type === 'state' && obj.common.role === 'date' && obj.common.type === 'string';
}

/**
 * Copies the value of a state, dates converted to milliseconds.
 *
 * @param adapter adapter instance
 * @param fromId full id of the source
 * @param toId full id of the target (may be the same)
 * @param date convert a date text to milliseconds
 */
async function copyState(adapter: ioBroker.Adapter, fromId: string, toId: string, date: boolean): Promise<void> {
    const state = await adapter.getForeignStateAsync(fromId);
    if (!state || state.val === null || state.val === undefined) {
        return;
    }
    if (fromId !== toId) {
        const current = await adapter.getForeignStateAsync(toId);
        if (current && current.ts >= state.ts) {
            return;
        }
    }
    let val: ioBroker.StateValue = state.val;
    if (date) {
        const ms = toMs(val);
        val = isNaN(ms) ? null : ms;
    }
    await adapter.setForeignStateAsync(toId, { val, ack: true, ts: state.ts, lc: state.lc });
}
