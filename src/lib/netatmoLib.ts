/**
 * Based on the "netatmo" package, originally created by Ali Karbassi (https://github.com/karbassi/netatmo/)
 * Licensed under MIT
 *
 * The MIT License (MIT)
 *
 * Copyright (c) Ali Karbassi, Patrick Arns, Ingo Fischer
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomInt } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { HomeEvents, HomesData, HomeStatus, Home, StationDevice } from './netatmoTypes';
import type { RequestBudget, RequestKind } from './requestBudget';
import type { PollGroup } from './types';

const BASE_URL = 'https://api.netatmo.com';

/** Pause after Netatmo reported the request limit without Retry-After (ms) */
const RATE_LIMIT_DEFAULT_PAUSE = 15 * 60 * 1000;
/** Maximum pause after Netatmo reported the request limit (ms) */
const RATE_LIMIT_MAX_PAUSE = 60 * 60 * 1000;
/** Lifetime of the cached homesdata (structure of the homes, changes rarely) (ms) */
const HOMESDATA_CACHE_TIME = 3 * 60 * 60 * 1000;
/** Requests of the product modules within this time are combined into one Netatmo request (ms) */
const HOMEDATA_COMBINE_DELAY = 1000;
/** Netatmo usually answers within seconds; without a limit a hanging connection would block an update forever */
const HTTP_TIMEOUT = 60 * 1000;
/** Number of consecutive transient failures after which they are logged as error */
const TRANSIENT_ERROR_THRESHOLD = 3;

const ERROR_STATUS_TEXTS: Record<number, string> = {
    1: 'unknown_error',
    2: 'internal_error',
    3: 'parser_error',
    5: 'command_invalid_params',
    6: 'device_unreachable',
    7: 'command_error',
    8: 'battery_level',
    14: 'busy',
    19: 'module_unreachable',
    23: 'nothing_to_modify',
    27: 'temporarily_banned',
};

/** Error of a Netatmo request with the information the adapter needs for logging */
export class NetatmoError extends Error {
    /** network error code, e.g. ETIMEDOUT */
    code?: string;
    statusCode?: number;
    /** Netatmo reported the request limit, or the request was not sent during the pause */
    rateLimited = false;
    /** temporary problem (no answer, 5xx, 429), reported as error only after several failures */
    transient = false;
    /** not worth a warning (missing scope rights) */
    ignorable = false;
    /** the stored tokens are invalid, a new login is needed */
    permanent = false;
}

/** Parameters of a request, serialized like the former 'request' package did */
type Params = Record<string, unknown>;

interface HttpOptions {
    url: string;
    method: 'GET' | 'POST';
    qs?: Params;
    form?: Params;
    /** JSON body */
    body?: unknown;
    headers?: Record<string, string>;
}

interface HttpResponse {
    statusCode: number;
    headers: Record<string, string>;
}

/** Arguments of authenticate() */
export interface AuthArgs {
    client_id: string;
    client_secret: string;
    scope?: string;
    /** stored tokens */
    access_token?: string;
    refresh_token?: string;
    /** OAuth callback */
    code?: string;
    state?: string;
    redirect_uri?: string;
    [key: string]: unknown;
}

/** Result of getOAuth2AuthenticateStartLink() */
export interface OAuthStartLink {
    url: string;
    state: string;
}

/** Answer of the token endpoint */
interface TokenAnswer {
    access_token: string;
    refresh_token: string;
    expires_in?: number;
}

/** Waiting request of a product for the combined home data */
interface PendingHomeData {
    types: string[];
    tag: RequestKind | undefined;
    resolve: (data: HomesData) => void;
    reject: (err: Error) => void;
}

/**
 * Serializes query/form parameters like the former 'request' package (qs library): arrays as
 * key[0]=a&key[1]=b, undefined values are skipped. Netatmo accepts this format, e.g. for gateway_types.
 *
 * @param params parameters
 * @param prefix key prefix for nested values
 * @returns encoded key=value pairs
 */
export function serializeParams(params: Params | undefined, prefix?: string): string[] {
    const parts: string[] = [];
    for (const [key, value] of Object.entries(params || {})) {
        const name = prefix ? `${prefix}[${key}]` : key;
        if (value === undefined) {
            continue;
        }
        if (value !== null && typeof value === 'object') {
            parts.push(...serializeParams(value as Params, name));
        } else {
            const primitive = value as string | number | boolean | null;
            parts.push(
                `${encodeURIComponent(name)}=${encodeURIComponent(primitive === null ? '' : String(primitive))}`,
            );
        }
    }
    return parts;
}

/**
 * Sends an HTTP request with the fetch built into Node.js.
 *
 * @param options request options
 * @returns response and body text; network errors are thrown as NetatmoError with code
 */
async function httpRequest(options: HttpOptions): Promise<{ response: HttpResponse; body: string }> {
    const headers: Record<string, string> = { ...(options.headers || {}) };
    const query = serializeParams(options.qs);
    let body: string | undefined;
    if (options.form) {
        // a body is not allowed for GET with fetch; Netatmo also reads the query
        if (options.method === 'GET') {
            query.push(...serializeParams(options.form));
        } else {
            body = serializeParams(options.form).join('&');
            headers['Content-Type'] = 'application/x-www-form-urlencoded';
        }
    } else if (options.body !== undefined) {
        body = JSON.stringify(options.body);
        headers['Content-Type'] = 'application/json';
        headers.Accept = 'application/json';
    }
    let url = options.url;
    if (query.length) {
        url += (url.includes('?') ? '&' : '?') + query.join('&');
    }

    try {
        const res = await fetch(url, {
            method: options.method,
            headers,
            body,
            signal: AbortSignal.timeout(HTTP_TIMEOUT),
        });
        const response = { statusCode: res.status, headers: Object.fromEntries(res.headers.entries()) };
        return { response, body: await res.text() };
    } catch (err) {
        const cause = err && err.cause;
        const code: string | undefined =
            err && (err.name === 'TimeoutError' || err.name === 'AbortError')
                ? 'ETIMEDOUT'
                : (cause && (cause.code || (cause.errors && cause.errors[0] && cause.errors[0].code))) ||
                  (err && err.code);
        const detail = (cause && cause.message) || (err && err.message) || String(err);
        const error = new NetatmoError(`${code || detail} ${url.split('?')[0]}`);
        error.code = code;
        throw error;
    }
}

/**
 * @param text answer of Netatmo
 * @returns parsed JSON or undefined if the text is no JSON
 */
function parseJson(text: string): any {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

/**
 * Merges homestatus and events into the modules of a home from homesdata.
 *
 * @param home home from homesdata (copy)
 * @param homeStatus result of homestatus
 * @param homeEvents result of getevents or null
 * @param types requested gateway types
 * @param onUnknownModule called if homestatus knows a module of the requested types homesdata does not know (new device)
 */
export function mergeHomeStatus(
    home: Home,
    homeStatus: HomeStatus | null | undefined,
    homeEvents: HomeEvents | null | undefined,
    types: string[],
    onUnknownModule: () => void,
): void {
    const modules = home.modules || [];
    const statusModules = (homeStatus && homeStatus.home && homeStatus.home.modules) || [];
    for (const statusModule of statusModules) {
        const aModule = modules.find(m => m.id === statusModule.id);
        if (aModule) {
            Object.assign(aModule, statusModule);
            // marker for deviceStatus: status data of this module was received
            aModule.statusReceived = true;
        } else if (
            !types.length ||
            types.includes(statusModule.type) ||
            (statusModule.bridge && modules.some(m => m.id === statusModule.bridge))
        ) {
            // homestatus also returns devices of other types (e.g. the weather station), which are
            // not in homesdata filtered by gateway_types; only a new device of the requested types
            // means that the cached home structure is outdated.
            onUnknownModule();
        }
    }
    for (const error of (homeStatus && homeStatus.errors) || []) {
        const aModule = modules.find(m => m.id === error.id);
        if (aModule) {
            aModule.errorStatus = ERROR_STATUS_TEXTS[error.code] || `unknown_error_${error.code}`;
        }
    }
    // homesdata only contains id and name of the persons, out_of_sight and last_seen come from
    // homestatus; without this merge atHome was never set
    const statusPersons = (homeStatus && homeStatus.home && homeStatus.home.persons) || [];
    for (const statusPerson of statusPersons) {
        const aPerson = (home.persons || []).find(p => p.id === statusPerson.id);
        if (aPerson) {
            Object.assign(aPerson, statusPerson);
        }
    }
    if (homeEvents && homeEvents.home && homeEvents.home.events) {
        home.events = homeEvents.home.events;
    }
}

/**
 * Filters the combined data to the gateway types of one product, like Netatmo does with
 * gateway_types: the gateways of these types and the modules bridged to them.
 *
 * @param data combined data
 * @param types gateway types of the product
 * @returns copy with filtered modules and events
 */
export function filterHomeData(data: HomesData, types: string[]): HomesData {
    const result: HomesData = JSON.parse(JSON.stringify(data));
    if (!types.length) {
        return result;
    }
    for (const home of result.homes || []) {
        if (!home.modules) {
            delete home.events;
            continue;
        }
        const gatewayIds = home.modules.filter(m => types.includes(m.type)).map(m => m.id);
        const modules = home.modules.filter(
            m => gatewayIds.includes(m.id) || (m.bridge && gatewayIds.includes(m.bridge)),
        );
        if (modules.length) {
            home.modules = modules;
            const ids = modules.map(m => m.id);
            if (home.events) {
                home.events = home.events.filter(event => ids.includes(event.module_id));
            }
        } else {
            delete home.modules;
            delete home.events;
        }
    }
    return result;
}

/**
 * Access to the Netatmo API for one adapter instance.
 *
 * Events: 'authenticated', 'access_token', 'refresh_token', 'error' (critical) and 'warning'.
 * Every instance has its own state, so several instances in one compact group do not share it.
 */
export class NetatmoApi extends EventEmitter {
    client_id = '';
    client_secret = '';
    scope = '';
    access_token: string | undefined;
    refresh_token: string | undefined;

    private readonly adapter: ioBroker.Adapter;
    /** counts the requests, see requestBudget.ts */
    private readonly budget: RequestBudget | null;
    /** kind of the requests started inside poll(), e.g. 'poll:weather' (follows async calls) */
    private readonly tag = new AsyncLocalStorage<RequestKind | undefined>();
    /** Time until requests are allowed again after Netatmo reported the request limit (ms timestamp) */
    private rateLimitedUntil = 0;
    private rateLimitSeen = false;
    private connected: boolean | undefined;
    private readonly failures: Record<string, number> = {};
    private readonly storedOAuthStates: Record<string, AuthArgs> = {};
    private refreshPending: Promise<TokenAnswer> | null = null;
    private authRefreshTimeout: ioBroker.Timeout | undefined;
    private authRetryTimeout: ioBroker.Timeout | undefined;
    private homesdataCache: { key: string; ts: number; data: HomesData } | null = null;
    private homedataPending: PendingHomeData[] = [];
    private homedataTimer: ioBroker.Timeout | undefined;

    /**
     * @param adapter adapter instance (timers are cleared automatically when the adapter stops)
     * @param budget request budget that counts all requests to Netatmo
     */
    constructor(adapter: ioBroker.Adapter, budget: RequestBudget | null) {
        super();
        this.adapter = adapter;
        this.budget = budget;
    }

    /**
     * Runs fn and marks the requests it starts as polling of a group (for the request budget).
     *
     * @param group 'weather', 'coach' or 'home'
     * @param fn function starting the update
     * @returns result of fn
     */
    poll<T>(group: PollGroup, fn: () => T): T {
        return this.tag.run(`poll:${group}`, fn);
    }

    /**
     * Sends a request; while Netatmo's request limit is reached, API requests are not sent at all but
     * answered with an error, so the limit is not used up any further.
     * Netatmo reports the limit with HTTP 429 or HTTP 403 + error.code 26. More requests (also token
     * refreshes) only extend the block, so they are blocked centrally here. Token requests (oauth2) are
     * still allowed, otherwise the access token would expire during the pause.
     *
     * @param options request options
     * @returns response and body text
     */
    private async request(options: HttpOptions): Promise<{ response: HttpResponse; body: string }> {
        const isAuth = options.url.includes('/oauth2/');
        if (this.rateLimitedUntil && Date.now() < this.rateLimitedUntil && !isAuth) {
            const err = new NetatmoError(
                `Netatmo request limit reached, requests paused until ${new Date(this.rateLimitedUntil).toLocaleTimeString()}`,
            );
            err.rateLimited = true;
            throw err;
        }
        // only requests to the Netatmo API count; the trailing slash keeps hosts like api.netatmo.com.example out
        if (this.budget && options.url.startsWith(`${BASE_URL}/`)) {
            this.budget.record(isAuth ? 'auth' : this.tag.getStore() || 'other');
        }
        return httpRequest(options);
    }

    /**
     * Starts the request pause after Netatmo reported the request limit.
     *
     * @param response HTTP response
     */
    private startRateLimitPause(response: HttpResponse | undefined): void {
        const header = response && response.headers && response.headers['retry-after'];
        let pause = RATE_LIMIT_DEFAULT_PAUSE;
        const seconds = parseInt(header || '', 10);
        if (!isNaN(seconds) && seconds > 0) {
            pause = seconds * 1000;
        } else if (header && !isNaN(Date.parse(header))) {
            pause = Date.parse(header) - Date.now();
        }
        pause = Math.min(Math.max(pause, 60 * 1000), RATE_LIMIT_MAX_PAUSE);
        const until = Date.now() + pause;
        if (until > this.rateLimitedUntil) {
            const first = !this.rateLimitedUntil || Date.now() >= this.rateLimitedUntil;
            this.rateLimitedUntil = until;
            if (first) {
                this.budget && this.budget.onLimitReached();
                this.adapter.log.warn(
                    `Netatmo request limit reached. Requests are paused until ${new Date(until).toLocaleTimeString()} and resume automatically. Tip: use own access data (see README) and avoid other programs that use the same Netatmo account.`,
                );
            }
        }
    }

    /**
     * Builds the error of a failed request.
     *
     * @param err network error
     * @param response HTTP response
     * @param body answer of Netatmo
     * @param message name of the request for the error text
     * @returns error
     */
    private requestError(
        err: NetatmoError | null,
        response: HttpResponse | undefined,
        body: string | undefined,
        message: string,
    ): NetatmoError {
        let errorMessage: string;
        let limitReached = !!response && response.statusCode === 429;
        const contentType = (response && response.headers && response.headers['content-type']) || '';
        if (body && response && contentType.includes('application/json')) {
            const parsed = parseJson(body);
            const apiError = parsed && parsed.error;
            if (apiError && apiError.code === 26) {
                limitReached = true;
            }
            if (apiError) {
                errorMessage = typeof apiError === 'string' ? apiError : apiError.message || JSON.stringify(apiError);
            } else {
                errorMessage = `Status code ${response.statusCode}`;
            }
        } else if (response) {
            errorMessage = `Status code ${response.statusCode}`;
        } else {
            errorMessage = err ? err.message || String(err) : 'No response';
        }

        if (limitReached) {
            this.startRateLimitPause(response);
        }

        const error = new NetatmoError(`${message}: ${errorMessage}`);
        error.statusCode = response ? response.statusCode : undefined;
        // Temporary Netatmo problems (no answer, 5xx, 429, "Service temporarily unavailable") are marked,
        // so reportResult() reports them as error only after several failures in a row.
        error.rateLimited = !!(err && err.rateLimited) || limitReached;
        error.transient =
            !response ||
            error.rateLimited ||
            response.statusCode >= 500 ||
            response.statusCode === 429 ||
            /temporarily unavailable|timeout|timed out/i.test(errorMessage);
        error.ignorable = errorMessage.includes('Application does not have the good scope rights');
        return error;
    }

    /**
     * @param body answer of Netatmo
     * @returns true if Netatmo reported an expired or invalid access token
     */
    private static isTokenError(body: string | undefined): boolean {
        const parsed = body ? parseJson(body) : undefined;
        const apiError = parsed && parsed.error;
        return !!apiError && (apiError.code === 2 || apiError.code === 3);
    }

    /** Resolves when an access token is available (requests before the login wait for it). */
    private waitAuthenticated(): Promise<void> {
        if (this.access_token) {
            return Promise.resolve();
        }
        return new Promise(resolve => this.once('authenticated', () => resolve()));
    }

    /**
     * Sends an API request with the access token. An expired or invalid token is refreshed once and
     * the request repeated.
     *
     * @param name name of the request for error texts
     * @param path API path, e.g. '/api/homesdata'
     * @param options method and parameters
     * @returns parsed answer of Netatmo
     */
    private async apiRequest(name: string, path: string, options: Omit<HttpOptions, 'url' | 'headers'>): Promise<any> {
        await this.waitAuthenticated();
        for (let attempt = 0; ; attempt++) {
            let response: HttpResponse | undefined;
            let body: string | undefined;
            try {
                ({ response, body } = await this.request({
                    ...options,
                    url: `${BASE_URL}${path}`,
                    headers: { Authorization: `Bearer ${this.access_token}` },
                }));
            } catch (err) {
                throw this.requestError(err, undefined, undefined, name);
            }
            if (response.statusCode === 200) {
                const parsed = parseJson(body);
                if (parsed === undefined) {
                    throw new NetatmoError(`${name}: invalid response`);
                }
                return parsed;
            }
            if (
                attempt === 0 &&
                this.refresh_token &&
                (response.headers['content-type'] || '').includes('application/json') &&
                NetatmoApi.isTokenError(body)
            ) {
                // Access token expired/invalid -> refresh once and repeat the request. Without a valid
                // refresh token the refresh error is reported, no endless loop.
                await this.refreshToken(this.refresh_token);
                continue;
            }
            throw this.requestError(null, response, body, name);
        }
    }

    /**
     * Link to the Netatmo login page for the OAuth flow.
     *
     * @param args client ID, redirect URI and scope
     * @returns link and state of the login
     */
    getOAuth2AuthenticateStartLink(args: AuthArgs): OAuthStartLink {
        const validChars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
        let state = '';
        for (let i = 0; i < 40; i++) {
            state += validChars.charAt(randomInt(validChars.length));
        }
        const url = `${BASE_URL}/oauth2/authorize?client_id=${encodeURIComponent(args.client_id)}&redirect_uri=${encodeURIComponent(args.redirect_uri || '')}&scope=${encodeURIComponent(args.scope || '')}&state=${state}`;
        this.storedOAuthStates[state] = args;
        return { url, state };
    }

    /**
     * Logs in with stored tokens or with the code of the OAuth callback.
     * http://dev.netatmo.com/doc/authentication
     *
     * With stored tokens the access token is refreshed: success -> 'authenticated'; invalid token (4xx) ->
     * 'error' with hint to log in again and rejection; network/server error -> new attempt after 60 s.
     * Without tokens and code an 'error' asks for the login in the instance configuration.
     *
     * @param args credentials
     */
    async authenticate(args: AuthArgs): Promise<void> {
        if (args.access_token) {
            this.client_id = args.client_id;
            this.client_secret = args.client_secret;
            this.scope = args.scope || 'read_homecoach read_station read_thermostat write_thermostat read_camera';
            const refreshToken = args.refresh_token || '';
            return new Promise((resolve, reject) => {
                const tryRefresh = (): void => {
                    this.refreshToken(refreshToken).then(
                        () => {
                            this.emit('authenticated');
                            resolve();
                        },
                        (err: NetatmoError) => {
                            if (err.permanent) {
                                this.setConnected(false);
                                const error = new Error(
                                    'Stored tokens are no longer valid. Please authenticate again in the instance configuration.',
                                );
                                this.emit('error', error);
                                reject(error);
                                return;
                            }
                            this.adapter.log.info('Token refresh failed, retrying in 60 seconds');
                            this.authRetryTimeout && this.adapter.clearTimeout(this.authRetryTimeout);
                            this.authRetryTimeout = this.adapter.setTimeout(tryRefresh, 60 * 1000);
                        },
                    );
                };
                tryRefresh();
            });
        }

        if (args.state && this.storedOAuthStates[args.state]) {
            const state = args.state;
            args = Object.assign(args, this.storedOAuthStates[state]);
            delete this.storedOAuthStates[state];
        }

        if (!args.client_id || !args.client_secret || !args.code || !args.redirect_uri) {
            // The login with username and password (grant_type password) was switched off by Netatmo in 2022
            const error = new Error(
                args.code
                    ? 'Authenticate: client ID, client secret or redirect URI missing.'
                    : 'Please Authenticate manually once using the Admin UI of this instance.',
            );
            this.emit('error', error);
            throw error;
        }

        this.client_id = args.client_id;
        this.client_secret = args.client_secret;
        this.scope = args.scope || 'read_homecoach read_station read_camera';

        const form = {
            code: args.code,
            redirect_uri: args.redirect_uri,
            grant_type: 'authorization_code',
            client_id: this.client_id,
            client_secret: this.client_secret,
            scope: this.scope,
        };
        this.adapter.log.debug(`netatmo: authenticate: grant_type=${form.grant_type}, scope=${form.scope}`);

        let response: HttpResponse | undefined;
        let body: string | undefined;
        try {
            ({ response, body } = await this.request({ url: `${BASE_URL}/oauth2/token`, method: 'POST', form }));
        } catch (err) {
            throw this.requestError(err, undefined, undefined, 'Authenticate error');
        }
        this.adapter.log.debug(`netatmo: authenticate status ${response.statusCode}`);
        const answer: TokenAnswer | undefined = response.statusCode === 200 ? parseJson(body) : undefined;
        if (!answer) {
            throw this.requestError(null, response, body, 'Authenticate error');
        }
        this.storeTokens(answer);
        this.emit('authenticated');
    }

    /**
     * Takes over new tokens and plans the next refresh.
     *
     * @param answer answer of the token endpoint
     */
    private storeTokens(answer: TokenAnswer): void {
        this.access_token = answer.access_token;
        this.refresh_token = answer.refresh_token;

        this.emit('access_token', this.access_token);
        this.emit('refresh_token', this.refresh_token);

        if (answer.expires_in) {
            this.authRefreshTimeout && this.adapter.clearTimeout(this.authRefreshTimeout);
            this.authRefreshTimeout = this.adapter.setTimeout(
                () => {
                    // refresh by timer without waiting caller: report the result here
                    this.refreshToken(answer.refresh_token).then(
                        () => this.reportResult('Token refresh', null),
                        err => this.reportResult('Token refresh', err),
                    );
                },
                (answer.expires_in - 10) * 1000,
            );
        }
    }

    /**
     * Gets a new access token.
     * Netatmo rotates the refresh token with every refresh since 04/2023 and invalidates the old one.
     * Parallel refreshes (several products with an expired token) would invalidate each other, so
     * only one refresh runs at a time; further callers wait for it.
     *
     * @param refreshToken refresh token, if none is known yet
     * @returns answer of the token endpoint
     */
    refreshToken(refreshToken: string): Promise<TokenAnswer> {
        if (!this.refreshPending) {
            this.refreshPending = this.doRefresh(refreshToken).finally(() => {
                this.refreshPending = null;
            });
        }
        return this.refreshPending;
    }

    /**
     * @param refreshToken refresh token, if none is known yet
     * @returns answer of the token endpoint
     */
    private async doRefresh(refreshToken: string): Promise<TokenAnswer> {
        const form = {
            grant_type: 'refresh_token',
            refresh_token: this.refresh_token || refreshToken,
            client_id: this.client_id,
            client_secret: this.client_secret,
        };
        this.adapter.log.debug('netatmo: authenticate_refresh');
        let response: HttpResponse | undefined;
        let body: string | undefined;
        try {
            ({ response, body } = await this.request({ url: `${BASE_URL}/oauth2/token`, method: 'POST', form }));
        } catch (err) {
            throw this.requestError(err, undefined, undefined, 'Authenticate refresh error');
        }
        if (response.statusCode !== 200) {
            const error = this.requestError(null, response, body, 'Authenticate refresh error');
            // the request limit is no reason to log in again
            error.permanent = response.statusCode >= 400 && response.statusCode < 500 && !error.rateLimited;
            throw error;
        }
        const answer: TokenAnswer | undefined = parseJson(body);
        if (!answer) {
            throw new NetatmoError('Authenticate refresh error: invalid response');
        }
        this.storeTokens(answer);
        return answer;
    }

    /**
     * Central logging of the result of a periodic API request.
     * Transient Netatmo outages are logged as warning for the first failures, as error once
     * TRANSIENT_ERROR_THRESHOLD consecutive requests failed, and the recovery is logged as info.
     * Other errors are logged as error immediately.
     *
     * @param source name of the requesting part, e.g. "Doorbell"
     * @param err error of the request, empty on success
     */
    reportResult(source: string, err: NetatmoError | Error | null | undefined): void {
        const log = this.adapter.log;
        const error = err as NetatmoError | null | undefined;
        const count = this.failures[source] || 0;
        if (error && error.rateLimited) {
            // already logged once when the pause started, see startRateLimitPause()
            this.rateLimitSeen = true;
            log.debug(`${source}: ${error.message}`);
            return;
        }
        if (!error && this.rateLimitSeen && Date.now() >= this.rateLimitedUntil) {
            this.rateLimitSeen = false;
            log.info('Netatmo requests resumed after the request limit pause');
        }
        if (!error) {
            this.setConnected(true);
            if (count) {
                // a single failed request was only logged as debug, so its recovery is debug too
                const text = `${source}: Netatmo API reachable again after ${count} failed request(s)`;
                count > 1 ? log.info(text) : log.debug(text);
                this.failures[source] = 0;
            }
            return;
        }
        if (error.ignorable) {
            log.debug(`${source}: ${error.message}`);
            return;
        }
        const failures = count + 1;
        this.failures[source] = failures;
        if (!error.transient || failures >= TRANSIENT_ERROR_THRESHOLD) {
            this.setConnected(false);
        }
        if (!error.transient) {
            log.error(`${source}: ${error.message}`);
        } else if (failures === 1) {
            // Netatmo returns single 503 ("Service temporarily unavailable") several times a day, which are
            // gone with the next update. Warn only from the 2nd failure in a row.
            log.debug(
                `${source}: Netatmo API temporarily not available (${error.message}), retrying with the next update (1/${TRANSIENT_ERROR_THRESHOLD})`,
            );
        } else if (failures < TRANSIENT_ERROR_THRESHOLD) {
            log.warn(
                `${source}: Netatmo API temporarily not available (${error.message}), retrying with the next update (${failures}/${TRANSIENT_ERROR_THRESHOLD})`,
            );
        } else if (failures === TRANSIENT_ERROR_THRESHOLD || failures % 10 === 0) {
            log.error(`${source}: Netatmo API not available for ${failures} requests in a row: ${error.message}`);
        } else {
            log.debug(`${source}: Netatmo API still not available (${failures}): ${error.message}`);
        }
    }

    /**
     * Updates the adapter state info.connection (only on change).
     *
     * @param connected true if the Netatmo cloud is reachable and the authentication is valid
     */
    setConnected(connected: boolean): void {
        if (this.connected === connected) {
            return;
        }
        this.connected = connected;
        void this.adapter.setState('info.connection', { val: connected, ack: true });
    }

    /**
     * Stops all pending token timers (called on adapter unload).
     */
    stop(): void {
        this.authRefreshTimeout && this.adapter.clearTimeout(this.authRefreshTimeout);
        this.authRetryTimeout && this.adapter.clearTimeout(this.authRetryTimeout);
        this.homedataTimer && this.adapter.clearTimeout(this.homedataTimer);
        this.authRefreshTimeout = undefined;
        this.authRetryTimeout = undefined;
        this.homedataTimer = undefined;
        this.removeAllListeners('authenticated');
    }

    /**
     * https://dev.netatmo.com/apidocumentation/weather#getstationsdata
     *
     * @returns weather stations with their modules
     */
    async getStationsData(): Promise<StationDevice[]> {
        const answer = await this.apiRequest('getStationsDataError error', '/api/getstationsdata', {
            method: 'GET',
        });
        this.adapter.log.debug(`getStationsData Raw Response: ${JSON.stringify(answer)}`);
        return (answer.body && answer.body.devices) || [];
    }

    /**
     * https://dev.netatmo.com/apidocumentation/aircare#gethomecoachsdata
     *
     * @returns Home Coaches
     */
    async getCoachData(): Promise<StationDevice[]> {
        const answer = await this.apiRequest('gethomecoachsdata error', '/api/gethomecoachsdata', { method: 'GET' });
        return (answer.body && answer.body.devices) || [];
    }

    /**
     * Switches a value of a module, e.g. the monitoring of a camera or the position of a shutter.
     * https://dev.netatmo.com/apidocumentation/control#setstate
     *
     * @param homeId home ID
     * @param moduleId module ID
     * @param fieldName field to set, e.g. 'monitoring'
     * @param fieldValue new value
     * @param bridgeId ID of the gateway of the module
     * @returns status answered by Netatmo
     */
    async setState(
        homeId: string,
        moduleId: string,
        fieldName: string,
        fieldValue: ioBroker.StateValue,
        bridgeId?: string,
    ): Promise<string | undefined> {
        if (!homeId || !moduleId || !fieldName || fieldValue === undefined || fieldValue === null) {
            throw new Error(`setState: home, module, field and value are required`);
        }
        const body = {
            home: {
                id: homeId,
                modules: [
                    {
                        id: moduleId,
                        bridge: typeof bridgeId === 'string' ? bridgeId : undefined,
                        [fieldName]: fieldValue,
                    },
                ],
            },
        };
        const answer = await this.apiRequest('setstate error', '/api/setstate', { method: 'POST', body });
        return answer && answer.status;
    }

    /**
     * https://dev.netatmo.com/apidocumentation/control#homesdata
     *
     * @param gatewayTypes gateway types to return
     * @returns structure of the homes
     */
    private async homesdata(gatewayTypes: string[]): Promise<HomesData> {
        const qs = gatewayTypes.length ? { gateway_types: gatewayTypes } : undefined;
        const answer = await this.apiRequest('homesdata error', '/api/homesdata', { method: 'GET', qs });
        return answer.body;
    }

    /**
     * https://dev.netatmo.com/apidocumentation/control#homestatus
     *
     * @param homeId home ID
     * @param gatewayTypes gateway types to return
     * @returns status of the modules of the home
     */
    private async homestatus(homeId: string, gatewayTypes: string[]): Promise<HomeStatus> {
        const qs = { home_id: homeId, gateway_types: gatewayTypes.length ? gatewayTypes : undefined };
        const answer = await this.apiRequest('homestatus error', '/api/homestatus', { method: 'GET', qs });
        return answer.body;
    }

    /**
     * https://dev.netatmo.com/apidocumentation/security#getevents
     *
     * @param homeId home ID
     * @returns events of the home
     */
    private async getevents(homeId: string): Promise<HomeEvents> {
        const answer = await this.apiRequest('getevents error', '/api/getevents', {
            method: 'GET',
            qs: { home_id: homeId },
        });
        return answer.body;
    }

    /**
     * Returns homesdata, merged with homestatus and the events of each home, filtered to the
     * requested gateway types.
     *
     * Cameras, doorbell, smoke/CO alarms and shutters are updated at the same time. Before, each product
     * requested homesdata + homestatus + getevents itself (3 requests per product and home). Now
     * requests within HOMEDATA_COMBINE_DELAY are combined into one update for all types, and homesdata
     * (structure of the homes) is cached for HOMESDATA_CACHE_TIME, like Home Assistant does. Netatmo
     * reduces the request limits from March 2027.
     *
     * @param gatewayTypes gateway types of the requesting product
     * @returns data like homesdata
     */
    homedataExtended(gatewayTypes: string[]): Promise<HomesData> {
        return new Promise((resolve, reject) => {
            this.homedataPending.push({ types: gatewayTypes, tag: this.tag.getStore(), resolve, reject });
            if (this.homedataTimer) {
                return;
            }
            this.homedataTimer = this.adapter.setTimeout(() => {
                this.homedataTimer = undefined;
                const pending = this.homedataPending;
                this.homedataPending = [];
                const allTypes = [...new Set(pending.flatMap(p => p.types))].sort();
                // a combined request is polling if at least one product polled (otherwise e.g. update after switching)
                const tagged = pending.find(p => p.tag);
                void this.tag.run(tagged ? tagged.tag : undefined, () =>
                    this.homedataCombined(allTypes).then(
                        data => pending.forEach(p => p.resolve(filterHomeData(data, p.types))),
                        err => pending.forEach(p => p.reject(err)),
                    ),
                );
            }, HOMEDATA_COMBINE_DELAY);
        });
    }

    /**
     * Forgets the cached homesdata, e.g. after Netatmo reported a changed home structure.
     */
    invalidateHomesData(): void {
        this.homesdataCache = null;
    }

    /**
     * Reads homesdata (cached), homestatus and getevents for all requested gateway types.
     *
     * @param types gateway types
     * @returns merged data, events of each home unfiltered
     */
    private async homedataCombined(types: string[]): Promise<HomesData> {
        const key = types.join(',');
        try {
            let homesdata: HomesData;
            const cache = this.homesdataCache;
            if (cache && cache.key === key && Date.now() - cache.ts < HOMESDATA_CACHE_TIME) {
                homesdata = cache.data;
            } else {
                homesdata = await this.homesdata(types);
                this.adapter.log.silly(`netatmo: homesdata: ${JSON.stringify(homesdata)}`);
                this.homesdataCache = { key, ts: Date.now(), data: homesdata };
            }
            // copy, the merge below must not change the cached data
            const homeData: HomesData = JSON.parse(JSON.stringify(homesdata || {}));

            for (const home of homeData.homes || []) {
                if (!home.modules || !home.modules.length) {
                    // no device of the requested types in this home, status and events not needed
                    continue;
                }
                const homeStatus = await this.homestatus(home.id, types);
                this.adapter.log.silly(`netatmo: homestatus for ${home.id}: ${JSON.stringify(homeStatus)}`);
                // Events are optional. Before, a failed getevents (e.g. "Service temporarily unavailable")
                // discarded homesdata/homestatus of the whole update.
                let homeEvents: HomeEvents | null = null;
                try {
                    homeEvents = await this.getevents(home.id);
                    this.adapter.log.silly(`netatmo: getevents for ${home.id}: ${JSON.stringify(homeEvents)}`);
                } catch (err) {
                    this.adapter.log.debug(
                        `netatmo: getevents for ${home.id} failed, continuing without events: ${err.message}`,
                    );
                }
                mergeHomeStatus(home, homeStatus, homeEvents, types, () => this.invalidateHomesData());
            }
            return homeData;
        } catch (err) {
            this.invalidateHomesData();
            throw err;
        }
    }

    /**
     * Registers the webhook for realtime events.
     * https://dev.netatmo.com/apidocumentation/security#addwebhook
     *
     * @param callbackUrl URL Netatmo sends the events to
     * @returns answer of Netatmo
     */
    async addWebHook(callbackUrl: string): Promise<unknown> {
        return this.apiRequest('addWebHook error', '/api/addwebhook', { method: 'POST', qs: { url: callbackUrl } });
    }

    /**
     * https://dev.netatmo.com/apidocumentation/security#setpersonsaway
     *
     * @param homeId home ID
     * @param personId person ID, empty: the whole home is set to away
     * @returns answer of Netatmo
     */
    async setPersonsAway(homeId: string, personId?: string): Promise<unknown> {
        return this.apiRequest('setPersonsAway error', '/api/setpersonsaway', {
            method: 'POST',
            qs: { home_id: homeId, person_id: personId || undefined },
        });
    }

    /**
     * https://dev.netatmo.com/apidocumentation/security#setpersonshome
     *
     * @param homeId home ID
     * @param personIds person IDs
     * @returns answer of Netatmo
     */
    async setPersonsHome(homeId: string, personIds?: string[] | string | null): Promise<unknown> {
        return this.apiRequest('setPersonsHome error', '/api/setpersonshome', {
            method: 'POST',
            qs: { home_id: homeId, person_ids: personIds || undefined },
        });
    }
}
