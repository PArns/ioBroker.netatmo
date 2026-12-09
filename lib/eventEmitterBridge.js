const EventEmitter = require('node:events');

class EventEmitterBridge extends EventEmitter {
    constructor(api, adapter) {
        // One bridge per adapter instance: the device modules of an instance share it, while several instances
        // in one compact group must each get their own
        const existing = EventEmitterBridge._instances.get(adapter.namespace);
        if (existing) {
            return existing;
        }
        super();
        EventEmitterBridge._instances.set(adapter.namespace, this);
        this.namespace = adapter.namespace;
        this.homeIds = [];

        if (!adapter.config.iotInstance) {
            adapter.log.warn(
                'Disable Realtime Events because no iot instance configured. Please see Adapter Readme for Details!',
            );
            return;
        }
        this.adapter = adapter;
        this.apiInstance = api;
        adapter.sendTo(adapter.config.iotInstance, 'getServiceEndpoint', { serviceName: 'netatmo' }, result => {
            if (result && result.error) {
                adapter.log.error(`Cannot get service endpoint for callbacks: ${result.error}`);
            }
            if (!result || !result.url || !result.stateID) {
                adapter.log.error(`Cannot get service endpoint for callbacks: ${JSON.stringify(result)}`);
                return;
            }
            this.callbackUrl = result.url;
            this.stateId = result.stateID;
            adapter.subscribeForeignStates(this.stateId);

            this.stateChangeHandler = (id, state) => {
                if (id === this.stateId && state && state.val && state.ack) {
                    try {
                        this.adapter.log.debug(`Websocket incoming alert: ${state.val}`);
                        const obj = JSON.parse(state.val);
                        // homesdata is cached for 3 h (netatmoLib.homedataCombined).
                        // Reload it with the next update when Netatmo reports a changed home structure.
                        if (
                            obj &&
                            ['topology_changed', 'home_event_changed'].includes(obj.push_type) &&
                            this.apiInstance
                        ) {
                            this.apiInstance.invalidateHomesData();
                        }
                        if (obj && this.homeIds.includes(obj.home_id)) {
                            this.emit('alert', obj);
                        }
                    } catch (e) {
                        adapter.log.error(`Cannot parse callback data: ${e.message}`);
                    }
                }
            };
            adapter.on('stateChange', this.stateChangeHandler);

            this.apiInstance.addWebHook(this.callbackUrl, (err, body) => {
                if (err) {
                    this.adapter.log.error(`Error while adding webhook: ${err}`);
                } else {
                    this.adapter.log.info(`Webhook added: ${JSON.stringify(body.toString())}`);
                }
            });
        });
    }

    joinHome(id) {
        if (!this.homeIds.includes(id)) {
            this.homeIds.push(id);
        }
    }

    destructor() {
        // Remove the bridge of this instance, otherwise the next constructor call (re-init after a new
        // authentication) would return this destroyed instance without webhook.
        if (EventEmitterBridge._instances.get(this.namespace) === this) {
            EventEmitterBridge._instances.delete(this.namespace);
        }
        if (this.stateChangeHandler && this.adapter) {
            this.adapter.removeListener('stateChange', this.stateChangeHandler);
            this.stateChangeHandler = null;
        }
        this.removeAllListeners();
        if (this.stateId && this.adapter) {
            this.adapter.unsubscribeForeignStates(this.stateId);
        }
        this.apiInstance = null;
        this.stateId = null;
        this.callbackUrl = null;
    }
}

/** @type {Map<string, EventEmitterBridge>} bridges per adapter namespace */
EventEmitterBridge._instances = new Map();

module.exports = EventEmitterBridge;
