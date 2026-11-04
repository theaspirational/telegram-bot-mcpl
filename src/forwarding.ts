import { isDeepStrictEqual } from 'node:util';
import type { CallbackQuery, InlineKeyboardMarkup, Message } from 'grammy/types';
import { DECISION_LIMITS, DECISION_PREFIX, decisionKeyboard, renderDecision, type Decisions, type DecisionRecord } from './decisions.js';
import type { Channel, MessageBinding, Pending, Store } from './state.js';
import { Telegram, TelegramFailure } from './telegram.js';
export const FORWARD_TOOL = {
    name: 'forward_message', description: 'Forward one known local message with provenance, or copy this bot’s retained callback keyboard. Copy reminders share one decision, never reopen decided questions. No fallback. Private-to-group transfers are NOT blocked by code. Unknown history is refused.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['sourceChannelId', 'messageId'], properties: {
            sourceChannelId: { type: 'string' }, messageId: { type: 'integer', minimum: 1 }, targetChannelId: { type: 'string' }, mode: { enum: ['forward', 'copy'], default: 'forward' }, silent: { type: 'boolean', default: true }, protectContent: { type: 'boolean', default: false },
        } }, _meta: { 'mcpl/class': ['comms'] },
};
type UI = {
    state: 'confirmed' | 'submitted' | 'uncertain';
    token?: string;
    updateId?: number;
};
export interface ForwardAlias {
    source: MessageBinding;
    target: MessageBinding;
    generation: string;
    expires: number;
    managed: boolean;
    lastUpdate: number;
    original: UI;
    copy: UI;
}
interface Creation {
    source: MessageBinding;
    generation: string;
    expires: number;
    state: 'submitted' | 'uncertain';
}
export interface ForwardState {
    aliases: ForwardAlias[];
    creating: Creation[];
}
/** Received authority is never replaced with canonical IDs in the durable update. */
export interface ForwardAdmission {
    received: MessageBinding;
    source: MessageBinding;
    generation: string;
    kind: 'choice' | 'restore';
    managed: boolean;
}
interface Host {
    authorize(id: string): Channel;
    check(id: string): () => void;
    decisionCheck(id: string): () => void;
    known(c: Channel, messageId: number): void;
    busy(id: string): boolean;
    fallback(item: Pending, admission: ForwardAdmission, data: string): void;
    serial<T>(id: string, action: () => Promise<T>): Promise<T>;
    normalSend<T>(chatId: number, action: () => Promise<T>, validate?: (result: T) => void): Promise<T>;
    pin(r: DecisionRecord, open: boolean, check: () => void, updateId: number): Promise<void>;
}
const key = (b: MessageBinding) => `${b.channelId}/${b.messageId}`;
const same = (a: MessageBinding, b: MessageBinding) => key(a) === key(b);
/** Local confirmation faults must remain distinguishable from transport ambiguity. */
class InvalidTransferConfirmation extends Error {}
const positive = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
const opaque = (v: unknown): v is string => typeof v === 'string' && /^[\w-]{22}$/.test(v);
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
/** Exists only while the forwarding switch is enabled. Never initializes state on reads. */
export class Forwarding {
    private reservations = new Map<string, Promise<void>>();
    constructor(private store: Store, private telegram: Telegram, private manager: Decisions | undefined, private host: Host) {
        const state = this.state;
        if (state) {
            const bad = (): never => { throw new Error('invalid forwarding state'); };
            if (!Array.isArray(state.aliases) || !Array.isArray(state.creating) || state.aliases.length + state.creating.length > DECISION_LIMITS.records)
                bad();
            for (const a of state.aliases) {
                this.binding(a.source);
                this.binding(a.target);
                if (!opaque(a.generation) || !Number.isSafeInteger(a.expires) || typeof a.managed !== 'boolean' || !Number.isSafeInteger(a.lastUpdate) || a.lastUpdate < -1 || same(a.source, a.target))
                    bad();
                for (const ui of [a.original, a.copy])
                    if (!ui || !['confirmed', 'submitted', 'uncertain'].includes(ui.state) || ui.token !== undefined && !opaque(ui.token) || ui.updateId !== undefined && (!Number.isSafeInteger(ui.updateId) || ui.updateId < 0))
                        bad();
            }
            for (const c of state.creating) {
                this.binding(c.source);
                if (!opaque(c.generation) || !Number.isSafeInteger(c.expires) || !['submitted', 'uncertain'].includes(c.state))
                    bad();
            }
            if (new Set(state.aliases.map(a => key(a.source))).size !== state.aliases.length || new Set(state.aliases.map(a => key(a.target))).size !== state.aliases.length || new Set(state.creating.map(c => key(c.source))).size !== state.creating.length)
                bad();
            this.capacity();
        }
        for (const p of store.data.pending)
            if (p.forwardAdmission) {
                const a = p.forwardAdmission;
                this.binding(a.received);
                this.binding(a.source);
                const cb = 'callback_query' in p.update ? p.update.callback_query : undefined;
                const c = store.data.channels[a.received.channelId];
                if (!opaque(a.generation) || !['choice', 'restore'].includes(a.kind) || typeof a.managed !== 'boolean' || !cb?.message || cb.message.chat.id !== c.chatId || cb.message.message_id !== a.received.messageId || 'message_thread_id' in cb.message && cb.message.message_thread_id !== undefined && cb.message.message_thread_id !== c.threadId)
                    throw new Error('conflicting forwarding admission');
            }
    }
    private get state(): ForwardState | undefined { return this.store.data.decisions?.forwarding; }
    private mutable(): ForwardState {
        this.store.data.decisions ??= { records: [], tombstones: [], outbox: [] };
        return this.store.data.decisions.forwarding ??= { aliases: [], creating: [] };
    }
    private binding(b: MessageBinding): void {
        const c = b && this.store.data.channels[b.channelId];
        if (!c || !positive(b.messageId) || b.channelId !== `telegram:${this.store.data.botId}:${c.chatId}:${c.threadId}`)
            throw new Error('invalid forwarding binding');
    }
    private capacity(additional = 0): void {
        if (bytes(this.store.data.decisions) + this.store.data.pending.reduce((n, p) => n + (p.forwardAdmission ? bytes(p.forwardAdmission) + 64 : 0) + (p.decisionAdmission ? bytes(p.decisionAdmission) + 64 : 0), 0) + additional > DECISION_LIMITS.bytes)
            throw new Error('forwarding state capacity reached');
    }
    restart(): void {
        if (!this.state)
            return;
        for (const c of this.state.creating)
            c.state = 'uncertain';
        for (const a of this.state.aliases)
            for (const ui of [a.original, a.copy])
                if (ui.state === 'submitted')
                    ui.state = 'uncertain';
        this.prune();
    }
    private record(a: {
        source: MessageBinding;
        generation: string;
    }): DecisionRecord | undefined {
        const r = this.manager?.get(a.source.channelId, a.source.messageId);
        return r?.generation === a.generation ? r : undefined;
    }
    private prune(): void {
        if (!this.state || !this.manager)
            return;
        for (const a of [...this.state.aliases])
            if (!this.record(a) || this.record(a)!.lastUpdate !== a.lastUpdate || a.expires <= Date.now() || !this.store.data.sent.some(s => same(s, a.target) && s.forwardGeneration === a.generation))
                this.retire(a);
        this.state.creating = this.state.creating.filter(c => !!this.record(c) && c.expires > Date.now());
    }
    private retire(a: ForwardAlias): void {
        const sent = this.store.data.sent.find(s => same(s, a.target));
        if (sent?.forwardGeneration === a.generation)
            sent.callbacks = []; // No ordinary fallback after alias authority is lost.
        if (a.original.state !== 'confirmed') {
            const r = this.record(a);
            if (r && r.lastUpdate === a.lastUpdate)
                r.phase = 'uncertain';
        }
        this.state!.aliases = this.state!.aliases.filter(v => v !== a);
        this.store.save();
    }
    async beforeEdit(channelId: string, messageId: number): Promise<void> {
        const b = { channelId, messageId };
        await this.reservations.get(key(b));
        for (const a of [...(this.state?.aliases ?? [])])
            if (same(a.source, b) || same(a.target, b))
                this.retire(a);
    }
    private alias(b: MessageBinding): ForwardAlias | undefined { return this.state?.aliases.find(a => same(a.target, b) || same(a.source, b)); }
    private source(source: MessageBinding): DecisionRecord {
        const r = this.manager?.get(source.channelId, source.messageId);
        if (!r || !this.manager!.owned(source.channelId, source.messageId))
            throw new Error('copy requires this bot’s retained authoritative source and keyboard');
        if (r.phase === 'decided')
            throw new Error('copy refused: decision is already decided; explicitly restore it first');
        if (r.phase === 'uncertain' || r.agentEditPending || r.operation?.state === 'submitted')
            throw new Error('copy refused: source decision is uncertain or busy');
        decisionKeyboard(r.markup);
        return r;
    }
    async transfer(args: Record<string, unknown>): Promise<unknown> {
        if (Object.keys(args).some(k => !['sourceChannelId', 'messageId', 'targetChannelId', 'mode', 'silent', 'protectContent'].includes(k)) || typeof args.sourceChannelId !== 'string' || !args.sourceChannelId || !positive(args.messageId) || args.targetChannelId !== undefined && (typeof args.targetChannelId !== 'string' || !args.targetChannelId) || args.mode !== undefined && !['forward', 'copy'].includes(String(args.mode)) || args.silent !== undefined && typeof args.silent !== 'boolean' || args.protectContent !== undefined && typeof args.protectContent !== 'boolean')
            throw new Error('invalid forward_message arguments');
        const source = { channelId: args.sourceChannelId, messageId: args.messageId };
        const targetId = args.targetChannelId as string | undefined ?? source.channelId;
        const mode = args.mode ?? 'forward';
        const from = this.host.authorize(source.channelId);
        const to = this.host.authorize(targetId);
        const sourceCheck = this.host.check(source.channelId);
        const targetCheck = this.host.check(targetId);
        const check = () => { sourceCheck(); targetCheck(); this.host.known(from, source.messageId); };
        check();
        this.prune();
        const r = mode === 'copy' ? this.source(source) : undefined;
        if (r && (this.alias(source) || this.state?.creating.some(c => same(c.source, source)) || this.reservations.has(key(source))))
            throw new Error('one active or uncertain reminder already exists');
        if (r && this.host.busy(source.channelId))
            throw new Error('copy refused: source channel is busy');
        let release: (() => void) | undefined;
        if (r) {
            this.reservations.set(key(source), new Promise<void>(resolve => { release = resolve; }));
        }
        try {
            return await this.host.serial(targetId, async () => {
                check();
                if (r && this.source(source) !== r)
                    throw new Error('copy source generation changed');
                if (r?.enrolled) {
                    this.host.decisionCheck(source.channelId)();
                    this.host.decisionCheck(targetId)();
                }
                const chat = await this.telegram.call(() => this.telegram.api.raw.getChat({ chat_id: from.chatId }));
                check();
                if (chat.has_protected_content)
                    throw new Error('protected source cannot be forwarded or copied');
                if (r && this.source(source) !== r)
                    throw new Error('copy source generation changed');
                const payload = { chat_id: to.chatId, ...(to.threadId ? { message_thread_id: to.threadId } : {}), from_chat_id: from.chatId, message_id: source.messageId, disable_notification: args.silent !== false, protect_content: args.protectContent === true };
                const intent: Creation | undefined = r ? { source, generation: r.generation, expires: r.expires, state: 'submitted' as const } : undefined;
                if (intent) {
                    this.capacity(4096);
                    const s = this.mutable();
                    if (s.aliases.length + s.creating.length >= DECISION_LIMITS.records)
                        throw new Error('forwarding state capacity reached');
                    s.creating.push(intent);
                }
                this.store.receipt(`transfer:${key(source)}`, 'submitted (remote outcome uncertain until response)');
                this.store.save();
                let response: Message | {
                    message_id: number;
                };
                const validate = (response: Message | { message_id: number }) => {
                    const id = response?.message_id;
                    if (!positive(id) || (mode === 'forward' && (!(response as Message).chat || (response as Message).chat.id !== to.chatId || (response as Message).message_thread_id !== undefined && (response as Message).message_thread_id !== to.threadId)) || [...(this.store.data.knownMessages ?? []), ...this.store.data.sent].some(b => b.messageId === id && this.store.data.channels[b.channelId]?.chatId === to.chatId)) {
                        if (intent)
                            intent.state = 'uncertain';
                        this.store.save();
                        throw new InvalidTransferConfirmation('Telegram transfer confirmation is invalid; outcome is uncertain');
                    }
                };
                try {
                    response = await this.host.normalSend(to.chatId, () => mode === 'forward' ? this.telegram.api.raw.forwardMessage(payload) : this.telegram.api.raw.copyMessage({ ...payload, reply_markup: r!.markup }), validate);
                }
                catch (e) {
                    if (intent) {
                        intent.state = 'uncertain';
                        if (e instanceof TelegramFailure && e.code !== undefined && e.code < 500)
                            this.state!.creating = this.state!.creating.filter(c => c !== intent);
                    }
                    this.store.receipt(`transfer:${key(source)}`, e instanceof TelegramFailure && e.code !== undefined && e.code < 500 ? `rejected (${e.code})` : 'uncertain');
                    this.store.save();
                    if (e instanceof InvalidTransferConfirmation) throw e;
                    throw new Error(e instanceof TelegramFailure && e.code !== undefined && e.code < 500 ? `Telegram rejected transfer (${e.code}); source may be protected or inaccessible` : 'Telegram transfer outcome is uncertain; inspect before another explicit request');
                }
                const id = response.message_id;
                const target = { channelId: targetId, messageId: id };
                let policyChangedAfterSubmit = false;
                try {
                    check();
                    if (r && (this.source(source) !== r || r.generation !== intent!.generation))
                        throw new Error('generation changed');
                    if (r?.enrolled) {
                        this.host.decisionCheck(source.channelId)();
                        this.host.decisionCheck(targetId)();
                    }
                }
                catch {
                    policyChangedAfterSubmit = true;
                }
                try {
                    this.store.rememberMessage(target);
                    if (r && !policyChangedAfterSubmit) {
                        // Alias actions are never put into Sent.callbacks: disabling forwarding
                        // must not resurrect a copied action as an unmanaged ordinary callback.
                        const a: ForwardAlias = { source, target, generation: r.generation, expires: r.expires, managed: r.enrolled, lastUpdate: r.lastUpdate, original: { state: 'confirmed' }, copy: { state: 'confirmed' } };
                        this.mutable().aliases.push(a);
                        this.state!.creating = this.state!.creating.filter(c => c !== intent);
                        this.store.sent({ ...target, callbacks: [], forwardGeneration: r.generation });
                    }
                    else if (intent)
                        intent.state = 'uncertain';
                    this.store.receipt(`transfer:${key(source)}`, `confirmed message:${id}`);
                    this.store.save();
                } catch {
                    // The remote copy exists, but failed persistence must not grant
                    // even transient in-memory action authority or invite a retry.
                    if (r) {
                        this.state!.aliases = this.state!.aliases.filter(a => !same(a.target, target));
                        this.store.data.sent = this.store.data.sent.filter(s => !same(s, target));
                    }
                    if (intent) {
                        intent.state = 'uncertain';
                        if (!this.mutable().creating.includes(intent)) this.state!.creating.push(intent);
                    }
                    try { this.store.save(); } catch { /* Storage remains unavailable; authority stays fenced in memory. */ }
                    throw new Error('Telegram transfer may have succeeded; local binding is uncertain and copy controls are unavailable');
                }
                return { channelId: targetId, messageId: id, sourceChannelId: source.channelId, sourceMessageId: source.messageId, mode, ...(r?.enrolled ? { decisionSource: source } : {}), ...(policyChangedAfterSubmit ? { policyChangedAfterSubmit: true, notice: 'Already-submitted transfer cannot be recalled; no copy callback authority was installed' } : {}) };
            });
        }
        finally {
            release?.();
            this.reservations.delete(key(source));
        }
    }
    /** Undefined is a refusal, never authority inferred from a supplied keyboard. */
    admission(received: MessageBinding, data: string, cb: CallbackQuery): ForwardAdmission | undefined {
        const m = cb.message as Message | undefined;
        if (!m || cb.inline_message_id || cb.from.is_bot || 'sender_chat' in m || m.from !== undefined && (m.from.id !== this.store.data.botId || !m.from.is_bot) || m.date !== 0 && !m.from)
            return;
        this.prune();
        const a = this.alias(received);
        const reservation = this.reservations.has(key(received));
        const source = a?.source ?? received;
        const r = a ? this.record(a) : reservation ? this.manager?.get(source.channelId, source.messageId) : undefined;
        if (!r || !this.manager?.owned(source.channelId, source.messageId) || r.agentEditPending || r.phase === 'uncertain')
            return;
        if (a && (a.generation !== r.generation || a.expires <= Date.now()))
            return;
        try {
            this.host.authorize(received.channelId);
            this.host.authorize(source.channelId);
        }
        catch {
            return;
        }
        const choice = r.markup.inline_keyboard.flat().some(b => 'callback_data' in b && b.callback_data === data);
        const ui = a && (same(received, a.target) ? a.copy : a.original);
        // An explicit press of a stored proposed token can reconcile a lost UI
        // response; it is a fresh action, never an automatic uncertain-write retry.
        const restore = r.enrolled && r.phase === 'decided' && !!ui?.token && data === DECISION_PREFIX + ui.token;
        if (restore) {
            try {
                this.host.decisionCheck(source.channelId)();
                this.host.decisionCheck(received.channelId)();
            }
            catch {
                return;
            }
        }
        if (!choice && !restore || !r.enrolled && same(received, source))
            return;
        return { received, source, generation: r.generation, kind: restore ? 'restore' : 'choice', managed: r.enrolled };
    }
    validateAdmission(a: ForwardAdmission): void {
        this.host.authorize(a.received.channelId);
        this.host.authorize(a.source.channelId);
    }
    enqueue(item: Pending, admission: ForwardAdmission, data: string): Promise<void> {
        if (item.forwardAdmission)
            return Promise.resolve();
        this.capacity(bytes(admission) + 128);
        item.forwardAdmission = admission;
        this.store.save();
        if (!admission.managed)
            return Promise.resolve();
        const sourceCheck = this.host.check(admission.source.channelId);
        const receivedCheck = this.host.check(admission.received.channelId);
        const run = this.reservations.get(key(admission.source)) ?? Promise.resolve();
        return run.then(() => this.host.serial(admission.source.channelId, async () => {
            const a = this.alias(admission.source);
            const r = a && this.record(a);
            if (!a && same(admission.source, admission.received)) {
                this.host.fallback(item, admission, data);
                return;
            }
            if (!a || !r || r.generation !== admission.generation || r.lastUpdate >= item.update.update_id)
                return;
            const current = () => { sourceCheck(); receivedCheck(); this.host.decisionCheck(admission.source.channelId)(); this.host.decisionCheck(admission.received.channelId)(); if (this.record(a) !== r || !this.state?.aliases.includes(a) || r.agentEditPending || r.generation !== admission.generation)
                throw new Error('decision generation changed'); };
            try {
                current();
                if (admission.kind === 'restore' && (r.phase !== 'decided' || data !== DECISION_PREFIX + (same(admission.received, a.target) ? a.copy.token : a.original.token)))
                    return;
                const restore = admission.kind === 'restore';
                // A logical revision revokes every old view control before any UI wait.
                for (const ui of [a.original, a.copy]) {
                    ui.state = 'uncertain';
                    delete ui.token;
                }
                a.lastUpdate = item.update.update_id;
                this.manager!.begin(r, item.update.update_id, restore ? 'restore' : 'choice');
                r.phase = restore ? 'open' : 'decided';
                r.chosen = restore ? undefined : data;
                if (!restore)
                    r.token = this.manager!.newToken();
                // Logical intent is complete; per-view submission flags independently fence crashes.
                r.operation!.state = 'confirmed';
                this.store.save();
                await this.editView(a, r, false, restore, current, item.update.update_id);
                return { a, r, restore, current };
            }
            catch {
                this.manager!.status(admission.source.channelId, admission.source.messageId, `update:${item.update.update_id}`, 'policy-cancelled', admission.kind === 'choice' ? item.update.update_id : undefined);
            }
        })).then(async (job) => {
            if (!job)
                return;
            // Never hold the source queue while acquiring the target queue (A→B/B→A).
            await this.host.serial(job.a.target.channelId, () => this.editView(job.a, job.r, true, job.restore, job.current, item.update.update_id));
        });
    }
    private async editView(a: ForwardAlias, r: DecisionRecord, copy: boolean, restore: boolean, policy: () => void, updateId: number): Promise<void> {
        const b = copy ? a.target : a.source;
        const ui = copy ? a.copy : a.original;
        const status = (code: 'edit-uncertain' | 'policy-cancelled') => this.manager!.status(b.channelId, b.messageId, `update:${updateId}`, code, restore ? undefined : updateId);
        try {
            policy();
            if (r.lastUpdate !== updateId)
                return;
            this.host.decisionCheck(b.channelId)();
            const check = this.host.check(b.channelId);
            check();
            const content = renderDecision(r.source, r.markup, restore ? undefined : r.chosen);
            const token = restore ? undefined : this.manager!.newToken();
            const markup: InlineKeyboardMarkup = restore ? r.markup : { inline_keyboard: [[{ text: 'Change decision', callback_data: DECISION_PREFIX + token }]] };
            ui.state = 'submitted';
            ui.updateId = updateId;
            ui.token = token;
            if (!copy)
                r.token = restore ? this.manager!.newToken() : token;
            this.store.save();
            policy();
            check();
            const c = this.store.data.channels[b.channelId];
            const response = await this.telegram.call(() => this.telegram.api.raw.editMessageText({ chat_id: c.chatId, message_id: b.messageId, ...content, reply_markup: markup }));
            if (!response || typeof response !== 'object' || response.message_id !== b.messageId || response.chat.id !== c.chatId || response.message_thread_id !== undefined && response.message_thread_id !== c.threadId || response.from?.id !== this.store.data.botId || response.from?.is_bot !== true || 'business_connection_id' in response || 'sender_chat' in response || 'caption' in response || !isDeepStrictEqual(response.reply_markup ?? { inline_keyboard: [] }, markup))
                throw new Error('unconfirmed view edit');
            policy();
            check();
            if (r.lastUpdate !== updateId)
                return;
            ui.state = 'confirmed';
            this.store.sent({ ...b, ...(copy ? { forwardGeneration: a.generation } : {}), callbacks: copy || !restore ? [] : r.markup.inline_keyboard.flatMap(row => row.flatMap(button => 'callback_data' in button ? [button.callback_data] : [])) });
            if (!copy)
                await this.host.pin(r, restore, policy, updateId);
        }
        catch {
            if (ui.updateId === updateId && ui.state === 'submitted')
                ui.state = 'uncertain';
            this.store.save();
            status(ui.state === 'uncertain' ? 'edit-uncertain' : 'policy-cancelled');
        }
    }
}
