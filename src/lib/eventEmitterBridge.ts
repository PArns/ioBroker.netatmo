import { EventEmitter } from 'node:events';
import type { NetatmoApi } from './netatmoLib';
import type { WebhookAlert } from './netatmoTypes';

/**
 * Receives the realtime events of Netatmo (webhook via iot instance) and passes the events of the
 * registered homes to the device modules ('alert').
 */
export class EventEmitterBridge extends EventEmitter {
    /** bridges per adapter namespace */
    private static readonly instances = new Map<string, EventEmitterBridge>();

    private readonly namespace: string = '';
    private homeIds: string[] = [];
    private adapter: ioBroker.Adapter | null = null;
    private apiInstance: NetatmoApi | null = null;
    private callbackUrl: string | null = null;
    private stateId: string | null = null;
    private stateChangeHandler: ioBroker.StateChangeHandler | null = null;

    /**
     * Returns the bridge of the adapter instance and creates it on first use.
     * One bridge per adapter instance: the device modules of an instance share it, while several instances
     * in one compact group must each get their own.
     *
     * @param api Netatmo API of the instance
     * @param adapter adapter instance
     * @returns bridge of this instance
     */
    static get(api: NetatmoApi, adapter: ioBroker.Adapter): EventEmitterBridge {
        return EventEmitterBridge.instances.get(adapter.namespace) || new EventEmitterBridge(api, adapter);
    }

    /**
     * @param api Netatmo API of the instance
     * @param adapter adapter instance
     */
    private constructor(api: NetatmoApi, adapter: ioBroker.Adapter) {
        super();
        EventEmitterBridge.instances.set(adapter.namespace, this);
        this.namespace = adapter.namespace;

        if (!adapter.config.iotInstance) {
            adapter.log.warn(
                'Disable Realtime Events because no iot instance configured. Please see Adapter Readme for Details!',
            );
            return;
        }
        this.adapter = adapter;
        this.apiInstance = api;
        adapter.sendTo(adapter.config.iotInstance, 'getServiceEndpoint', { serviceName: 'netatmo' }, answer => {
            const result = answer as { error?: string; url?: string; stateID?: string } | undefined;
            if (result && result.error) {
                adapter.log.error(`Cannot get service endpoint for callbacks: ${result.error}`);
            }
            if (!result || !result.url || !result.stateID) {
                adapter.log.error(`Cannot get service endpoint for callbacks: ${JSON.stringify(result)}`);
                return;
            }
            this.callbackUrl = result.url;
            this.stateId = result.stateID;
            void adapter.subscribeForeignStates(result.stateID);

            this.stateChangeHandler = (id, state) => {
                if (id === this.stateId && state && state.val && state.ack) {
                    try {
                        adapter.log.debug(`Websocket incoming alert: ${String(state.val)}`);
                        const obj: WebhookAlert | null = JSON.parse(String(state.val));
                        // homesdata is cached for 3 h (netatmoLib.homedataCombined).
                        // Reload it with the next update when Netatmo reports a changed home structure.
                        if (
                            obj &&
                            !!obj.push_type &&
                            ['topology_changed', 'home_event_changed'].includes(obj.push_type) &&
                            this.apiInstance
                        ) {
                            this.apiInstance.invalidateHomesData();
                        }
                        if (obj && obj.home_id && this.homeIds.includes(obj.home_id)) {
                            this.emit('alert', obj);
                        }
                    } catch (e) {
                        adapter.log.error(`Cannot parse callback data: ${e.message}`);
                    }
                }
            };
            adapter.on('stateChange', this.stateChangeHandler);

            api.addWebHook(result.url).then(
                body => adapter.log.info(`Webhook added: ${JSON.stringify(body)}`),
                err => adapter.log.error(`Error while adding webhook: ${err.message}`),
            );
        });
    }

    /**
     * Passes the realtime events of this home to the listeners.
     *
     * @param id Netatmo home ID
     */
    joinHome(id: string): void {
        if (!this.homeIds.includes(id)) {
            this.homeIds.push(id);
        }
    }

    /** Stops the bridge (adapter stop or re-init after a new authentication). */
    destructor(): void {
        // Remove the bridge of this instance, otherwise the next get() (re-init after a new
        // authentication) would return this destroyed instance without webhook.
        if (EventEmitterBridge.instances.get(this.namespace) === this) {
            EventEmitterBridge.instances.delete(this.namespace);
        }
        if (this.stateChangeHandler && this.adapter) {
            this.adapter.removeListener('stateChange', this.stateChangeHandler);
            this.stateChangeHandler = null;
        }
        this.removeAllListeners();
        if (this.stateId && this.adapter) {
            void this.adapter.unsubscribeForeignStates(this.stateId);
        }
        this.apiInstance = null;
        this.stateId = null;
        this.callbackUrl = null;
    }
}
