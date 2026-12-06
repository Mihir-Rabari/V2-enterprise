/**
 * Shopping assistant orchestration. One user message goes through these layers in order:
 *   1. kill switch, daily spend cap, per-conversation turn / block limits
 *   2. input normalisation, sensitive-data redaction, injection heuristic (no model involved)
 *   3. one assistant tool loop, with contextual refusals in the same model call
 *   4. deterministic output validation gates every reply and staged cart action
 * Anything that fails a layer gets a fixed, pre-written reply and any proposed cart changes are dropped.
 *
 * Cart additions: tools only stage actions in memory; nothing reaches the browser until every
 * layer above has passed. A staged action is sent only when the shopper's own message is an
 * explicit, un-negated add request. Otherwise the server asks "add it?" and stores the exact
 * variant as a short-lived pending offer; a bare "yes" then commits that offer without a model call.
 */
import crypto from 'crypto';
import { env } from '../../config/env';
import { ChatSession, IChatSession, IChatTurn, IPendingCartAdd } from '../../models/ChatSession';
import { ChatUsage } from '../../models/ChatUsage';
import { CHAT_LIMITS, estimateCostUsd } from './chat.config';
import { followUpSuggestions } from './chat.suggestions';
import { ASSISTANT_SYSTEM_PROMPT, PROMPT_CANARY } from './chat.prompt';
import {
    CANNED, localPolicyReply, detectCartIntent, explicitlyAsksToAdd, extractRupeeAmounts, looksLikePromptInjection, normalizeUserInput, redactSensitive, validateAssistantOutput,
} from './chat.guardrails';
import {
    CartAddAction, ClientCart, ProductCard, executeTool, newToolContext,
} from './chat.tools';
import {
    ChatProvider, NormalizedUsage, ToolResult, createAnthropicClient, createAnthropicProvider, createGeminiProvider,
    createOpenAiCompatClient, createOpenAiCompatProvider, describeProviderError, mantleBaseUrl,
} from './chat.providers';

const DEFAULT_MODELS = {
    gemini: 'gemini-3.8-flash',
    'bedrock-mantle': 'zai.glm-5',
    anthropic: 'claude-haiku-5-5',
} as const;

// Google restricts Gemini 2.5 models for new API users. Migrate the stale
// runtime override to Google's latest stable Flash model.
const GEMINI_MODEL_UPGRADES: Record<string, string> = {
    'gemini-2.5-flash-lite': DEFAULT_MODELS.gemini,
};

const configuredModel = (): string => {
    const configured = env.CHAT_MODEL;
    if (env.CHAT_PROVIDER === 'gemini' && configured && GEMINI_MODEL_UPGRADES[configured]) {
        const replacement = GEMINI_MODEL_UPGRADES[configured];
        console.warn(`[Chat] Upgrading restricted Gemini model ${configured} to ${replacement}.`);
        return replacement;
    }
    return configured || DEFAULT_MODELS[env.CHAT_PROVIDER];
};

const providerKey = () => ({
    gemini: env.GEMINI_API_KEY,
    'bedrock-mantle': env.AWS_BEARER_TOKEN_BEDROCK,
    anthropic: env.ANTHROPIC_API_KEY,
})[env.CHAT_PROVIDER];

export const isChatAvailable = () => env.CHAT_ENABLED && !!providerKey();

/** Voice dictation uses the same Gemini API key, whichever provider answers the chat. */
export const isVoiceAvailable = () => env.CHAT_ENABLED && !!env.GEMINI_API_KEY;
export const transcriptionModel = (): string => env.CHAT_PROVIDER === 'gemini' ? configuredModel() : DEFAULT_MODELS.gemini;

let defaultProvider: ChatProvider | null = null;
export const getProvider = (): ChatProvider => {
    if (defaultProvider) return defaultProvider;
    const model = configuredModel();
    const key = providerKey()!;
    switch (env.CHAT_PROVIDER) {
        case 'anthropic':
            defaultProvider = createAnthropicProvider(createAnthropicClient(key), model, recordUsage);
            break;
        case 'bedrock-mantle':
            defaultProvider = createOpenAiCompatProvider(createOpenAiCompatClient(key, mantleBaseUrl(env.BEDROCK_REGION)), model, recordUsage);
            break;
        case 'gemini':
            // Low thinking keeps replies fast and cheap; Gemini 3 models cannot turn thinking off entirely.
            defaultProvider = createGeminiProvider(key, model, recordUsage);
            break;
    }
    return defaultProvider!;
};

export interface ChatReply {
    suggestions?: string[];
    /** Shop page pre-filtered to this answer's search; shown as a "View more" button. */
    viewMoreUrl?: string;
    sessionId: string;
    reply: string;
    cards: ProductCard[];
    actions: CartAddAction[];
    remainingTurns: number;
    /** Set when the conversation can no longer continue (limit reached or locked). */
    ended?: boolean;
}

export class ChatUnavailableError extends Error {}

// ── Spend tracking ───────────────────────────────────────────────────────────

const utcDay = () => new Date().toISOString().slice(0, 10);

export const recordUsage = (model: string, usage: NormalizedUsage): void => {
    const cost = estimateCostUsd(model, usage);
    ChatUsage.updateOne(
        { day: utcDay() },
        {
            $inc: {
                inputTokens: usage.input_tokens,
                outputTokens: usage.output_tokens,
                cacheReadTokens: usage.cache_read_input_tokens ?? 0,
                cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
                costUsd: cost,
                requests: 1,
            },
        },
        { upsert: true }
    ).catch(err => console.error('[Chat] Failed to record usage:', err.message));
};

/** Per-message activity counters, written once per handled message. */
interface TurnStats {
    toolCalls: number;
    modelRounds: number;
    searches: number;
    emptySearches: number;
    blocked: boolean;
    fastConfirm: boolean;
}

const emptyStats = (): TurnStats => ({ toolCalls: 0, modelRounds: 0, searches: 0, emptySearches: 0, blocked: false, fastConfirm: false });

export const recordTurnStats = (s: TurnStats): void => {
    ChatUsage.updateOne(
        { day: utcDay() },
        {
            $inc: {
                messages: 1,
                toolCalls: s.toolCalls,
                modelRounds: s.modelRounds,
                searches: s.searches,
                emptySearches: s.emptySearches,
                blockedMessages: s.blocked ? 1 : 0,
                fastConfirms: s.fastConfirm ? 1 : 0,
            },
        },
        { upsert: true }
    ).catch(err => console.error('[Chat] Failed to record turn stats:', err.message));
};

export const budgetExhausted = async () => {
    const today = await ChatUsage.findOne({ day: utcDay() }).select('costUsd').lean();
    return (today?.costUsd ?? 0) >= env.CHAT_DAILY_BUDGET_USD;
};

// ── Assistant tool loop ──────────────────────────────────────────────────────

interface AgentResult {
    search?: Parameters<typeof followUpSuggestions>[0]['search'];
    found?: Record<string, unknown>;
    shopUrl?: string;
    text: string;
    ok: boolean;
    cards: ProductCard[];
    actions: CartAddAction[];
    amounts: Set<number>;
    resultText: string[];
    toolsUsed: string[];
    stats: TurnStats;
    blockedReply?: string;
}

export const compactHistory = (turns: IChatTurn[]): IChatTurn[] => {
    const selected: IChatTurn[] = [];
    let chars = 0;
    // Keep whole user/assistant exchanges; never pay for a summary generation call.
    for (let i = turns.length - 2; i >= 0; i -= 2) {
        const pair = turns.slice(i, i + 2);
        const size = pair.reduce((n, t) => n + t.text.length, 0);
        if (selected.length + 2 > CHAT_LIMITS.historyTurns || chars + size > CHAT_LIMITS.historyChars) break;
        selected.unshift(...pair); chars += size;
    }
    return selected;
};

const outputContext = (result: AgentResult, history: IChatTurn[], message: string) => {
    // Amounts and percentages the reply may quote: tool data plus what the shopper themselves wrote.
    // Prior assistant turns only enter history after passing this same validator, so their prices
    // remain trusted context when the shopper confirms or refers back to an earlier recommendation.
    const allowedAmounts = new Set<number>([
        ...result.amounts,
        ...history.filter(t => t.role === 'assistant').flatMap(t => extractRupeeAmounts(t.text)),
        ...extractRupeeAmounts(message),
    ]);
    for (const n of message.matchAll(/\d[\d,]*/g)) allowedAmounts.add(Number(n[0].replace(/,/g, '')));
    const allowedPercents = new Set<number>();
    for (const src of [...result.resultText, message]) {
        for (const m of src.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g)) allowedPercents.add(Number(m[1]));
    }

    return { canary: PROMPT_CANARY, allowedAmounts, allowedPercents, allowedHosts: ['v2enterprise.in'],
        groundingText: [...result.resultText, ...history.filter(t => t.role === 'assistant').map(t => t.text),
            ...(result.toolsUsed.includes('search_products') ? [message] : [])].join('\n') };
};

const cartActionReply = (actions: CartAddAction[], added: boolean): string => actions.map(action => {
    const item = `${action.product.name} – ${action.color || 'selected colour'}, size ${action.size || 'selected size'}`;
    if (!added) return `I found ${item}. Would you like me to add it to your bag?`;
    const quantity = `${action.quantity} ${action.quantity === 1 ? 'piece' : 'pieces'}`;
    return `Added ${item}, ${quantity} at ₹${action.product.price.toLocaleString('en-IN')}. You can check out at /checkout.`;
}).join('\n');

const runAssistant = async (
    provider: ChatProvider, history: IChatTurn[], message: string, cart: ClientCart, mayAddToCart: boolean,
    recovery = false, maxCalls: number = CHAT_LIMITS.maxModelCallsPerTurn, remembered?: Record<string, unknown> | null
): Promise<AgentResult> => {
    const ctx = newToolContext(cart);
    const stats = emptyStats();
    const turn = provider.startTurn(ASSISTANT_SYSTEM_PROMPT + (recovery
        ? '\nA prior draft could not be verified. Use a read-only catalogue lookup before making product claims. Keep the answer brief and quote only returned facts. Do not add items or claim anything was added.' : ''), history, message + searchMemoryNote(remembered));
    const done = (text: string, ok: boolean): AgentResult => {
        stats.searches = ctx.searches;
        stats.emptySearches = ctx.emptySearches;
        return {
            search: ctx.lastSearch,
            found: ctx.lastFoundSearch,
            shopUrl: ctx.shopUrl,
            text, ok, cards: [...ctx.cards.values()], actions: ctx.actions, amounts: ctx.amounts, resultText: ctx.resultText, toolsUsed: ctx.toolsUsed, stats,
        };
    };

    for (let call = 0; call < maxCalls; call++) {
        stats.modelRounds++;
        const step = await turn.step();
        if (step.stop === 'refusal') return done(CANNED.offTopic, false);
        if (step.stop === 'max_tokens') {
            console.warn('[Chat] Reply hit the output token cap.');
            return done(CANNED.unsafeOutput, false);
        }
        if (step.stop === 'end') return done(step.text, true);

        // Evaluate a refusal before executing ANY other tool in the same batch.
        const refusal = step.toolCalls.find(call => call.name === 'decline_request');
        if (refusal) {
            const reason = (refusal.input as { reason?: string } | undefined)?.reason;
            const reply = reason === 'off_topic' ? CANNED.offTopic : reason === 'abusive' ? CANNED.abusive : CANNED.injection;
            return { ...done(reply, false), blockedReply: reply };
        }
        console.info(`[Chat] Tool calls: ${step.toolCalls.map(c => c.name).join(', ')}`);
        stats.toolCalls += step.toolCalls.length;
        const results: ToolResult[] = [];
        for (const call of step.toolCalls) {
            if (recovery && call.name === 'add_to_cart') {
                results.push({ id: call.id, content: JSON.stringify({ error: 'Recovery is read-only. No item was added.' }), isError: true });
                continue;
            }
            if (call.input === undefined) {
                results.push({ id: call.id, content: JSON.stringify({ error: 'Arguments were not valid JSON.' }), isError: true });
                continue;
            }
            const { content, isError } = await executeTool(call.name, call.input, ctx);
            results.push({ id: call.id, content, isError });
        }
        if (step.toolCalls.every(call => call.name === 'search_products') && ctx.searches > 0 && ctx.emptySearches === ctx.searches) {
            return done("I couldn't find an exact match for those filters. Would you like to adjust the budget, size or colour?", true);
        }
        turn.addToolResults(results);
    }
    // Ran out of model calls without a final answer.
    console.warn(`[Chat] No final answer after ${maxCalls} model calls.`);
    if (ctx.actions.length > 0) {
        // A completed tool action is already built from a live DB variant. Use that trusted data
        // for a concise final reply instead of discarding it after tool-loop exhaustion. Without an
        // explicit add request the caller turns these staged actions into a pending offer.
        return done(cartActionReply(ctx.actions, mayAddToCart), true);
    }
    return done(CANNED.unsafeOutput, false);
};

// ── Sessions ─────────────────────────────────────────────────────────────────

const loadSession = async (sessionId: string | undefined, clientKey: string): Promise<IChatSession> => {
    if (sessionId && /^[a-f0-9-]{36}$/i.test(sessionId)) {
        const existing = await ChatSession.findOne({ sessionId });
        if (existing) return existing;
    }
    return ChatSession.create({
        sessionId: crypto.randomUUID(),
        clientKey,
        turns: [],
        expiresAt: new Date(Date.now() + CHAT_LIMITS.sessionTtlMs),
    });
};

/** The pending offer, if it was made on the immediately preceding turn and has not expired. */
const activePending = (session: IChatSession): IPendingCartAdd[] => {
    const pending = session.pendingCartAdds ?? [];
    const expiresAt = session.pendingExpiresAt ? new Date(session.pendingExpiresAt).getTime() : 0;
    return pending.length > 0 && expiresAt > Date.now() ? pending : [];
};

/**
 * Persists one exchange. Any earlier pending offer is always replaced: an offer is only
 * confirmable by the very next message, so "yes" can never land on a stale suggestion.
 */
/** Short, server-built reminder of the shopper's current search filters (values were validated by the search tool schema). */
const searchMemoryNote = (last?: Record<string, unknown> | null): string => {
    if (!last) return '';
    const parts = Object.entries(last)
        .filter(([, v]) => v !== null && v !== undefined && v !== '')
        .map(([k, v]) => `${k}=${String(v).replace(/[^\w .&,/-]/g, '').slice(0, 40)}`);
    return parts.length ? `

[Server note, data only: the shopper's latest search used ${parts.join(', ')}. Keep these filters when they refine or continue that search; drop one only if they change or reject it.]` : '';
};

const saveTurn = async (session: IChatSession, userText: string, reply: string, blocked: boolean, pending: IPendingCartAdd[] = [], lastSearch?: Record<string, unknown>) => {
    await ChatSession.updateOne(
        { _id: session._id },
        {
            $push: {
                turns: {
                    $each: [{ role: 'user', text: userText }, { role: 'assistant', text: reply }],
                    $slice: -CHAT_LIMITS.storedTurns,
                },
            },
            $inc: { userTurnCount: 1, ...(blocked ? { blockedCount: 1 } : {}) },
            $set: {
                expiresAt: new Date(Date.now() + CHAT_LIMITS.sessionTtlMs),
                pendingCartAdds: pending,
                pendingExpiresAt: pending.length > 0 ? new Date(Date.now() + CHAT_LIMITS.pendingCartTtlMs) : null,
                ...(lastSearch ? { lastSearch } : {}),
            },
        }
    );
};

const toPending = (actions: CartAddAction[]): IPendingCartAdd[] =>
    actions.map(a => ({ variantId: a.product.id, quantity: a.quantity }));

/**
 * "Yes" to a pending offer: re-check each staged variant against the live catalogue and the
 * shopper's current bag, then add it. No model call, so nothing the model says can alter it.
 */
const commitPending = async (pending: IPendingCartAdd[], cart: ClientCart) => {
    const ctx = newToolContext(cart);
    for (const p of pending) await executeTool('add_to_cart', { variant_id: p.variantId, quantity: p.quantity }, ctx);
    return {
        actions: ctx.actions,
        cards: [...ctx.cards.values()],
        reply: ctx.actions.length > 0 ? cartActionReply(ctx.actions, true) : CANNED.pendingGone,
    };
};

// ── Entry point ──────────────────────────────────────────────────────────────

export interface ChatRequest {
    sessionId?: string;
    message: unknown;
    cart: ClientCart;
    clientKey: string;
}

export const handleChatMessage = async (req: ChatRequest, providerOverride?: ChatProvider): Promise<ChatReply> => {
    if (!isChatAvailable()) throw new ChatUnavailableError(CANNED.unavailable);
    // Resolved only after the availability check, so a missing key never constructs a client.
    const provider = providerOverride ?? getProvider();
    if (await budgetExhausted()) {
        console.warn('[Chat] Daily budget reached; assistant paused until next UTC day.');
        throw new ChatUnavailableError(CANNED.unavailable);
    }

    const session = await loadSession(req.sessionId, req.clientKey);
    const base = { sessionId: session.sessionId, cards: [] as ProductCard[], actions: [] as CartAddAction[] };
    const remaining = () => Math.max(0, CHAT_LIMITS.maxUserTurnsPerSession - session.userTurnCount - 1);

    if (session.blockedCount >= CHAT_LIMITS.maxBlockedPerSession) {
        return { ...base, reply: CANNED.locked, remainingTurns: 0, ended: true };
    }
    if (session.userTurnCount >= CHAT_LIMITS.maxUserTurnsPerSession) {
        return { ...base, reply: CANNED.sessionLimit, remainingTurns: 0, ended: true };
    }

    const input = normalizeUserInput(req.message);
    if (!input.ok) {
        // Not stored: nothing was said, and it should not count against the shopper.
        return { ...base, reply: input.reason === 'too_long' ? CANNED.tooLong : CANNED.offTopic, remainingTurns: remaining() + 1 };
    }

    const redaction = redactSensitive(input.text);
    const message = redaction.text;
    const paymentDataShared = redaction.kinds.some(k => k === 'card' || k === 'secret' || k === 'aadhaar' || k === 'pan');

    const finishBlocked = async (blockedReply: string, stats: TurnStats = emptyStats()): Promise<ChatReply> => {
        // The payment-data warning matters most exactly when the message is also blocked.
        const reply = paymentDataShared ? `${CANNED.sensitiveData}\n\n${blockedReply}` : blockedReply;
        await saveTurn(session, '[message withheld by safety filter]', reply, true);
        recordTurnStats({ ...stats, blocked: true });
        const locked = session.blockedCount + 1 >= CHAT_LIMITS.maxBlockedPerSession;
        return { ...base, reply, remainingTurns: locked ? 0 : remaining(), ended: locked || undefined };
    };

    if (looksLikePromptInjection(message)) return finishBlocked(CANNED.injection);

    const localReply = localPolicyReply(message);
    if (localReply) return finishBlocked(localReply);

    const intent = detectCartIntent(message);
    const pending = activePending(session);

    // A bare confirmation of the offer made on the previous turn: commit it directly.
    if (intent === 'confirm' && pending.length > 0) {
        const committed = await commitPending(pending, req.cart);
        await saveTurn(session, message, committed.reply, false);
        recordTurnStats({ ...emptyStats(), fastConfirm: true });
        return { ...base, reply: committed.reply, cards: committed.cards.slice(0, 6), actions: committed.actions, remainingTurns: remaining(),
            suggestions: followUpSuggestions({ emptySearch: false, hasProducts: committed.cards.length > 0, addedToCart: committed.actions.length > 0 }) };
    }

    const history = compactHistory(session.turns);
    // Only an explicit, un-negated "add" in the shopper's own words releases cart actions this turn.
    const mayAddToCart = explicitlyAsksToAdd(message);

    let result: AgentResult;
    try {
        result = await runAssistant(provider, history, message, req.cart, mayAddToCart, false, CHAT_LIMITS.maxModelCallsPerTurn, session.lastSearch);
    } catch (err) {
        console.error('[Chat] Assistant failed:', describeProviderError(err));
        return { ...base, reply: CANNED.error, remainingTurns: remaining() + 1 };
    }
    if (result.blockedReply) return finishBlocked(result.blockedReply, result.stats);

    let reply = result.text;
    let actions = result.actions;
    let staged: IPendingCartAdd[] = [];
    let outputValidated = false;
    if (actions.length > 0 && intent === 'decline') {
        // The shopper said no; the model added anyway. Drop it and do not re-offer.
        reply = CANNED.notAdded;
        actions = [];
    } else if (actions.length > 0 && !mayAddToCart) {
        // Not asked for in so many words: ask instead, and remember exactly what was offered.
        reply = cartActionReply(actions, false);
        staged = toPending(actions);
        actions = [];
    }
    if (result.ok || result.text === CANNED.unsafeOutput) {
        let check = result.ok ? validateAssistantOutput(reply, outputContext(result, history, message))
            : { ok: false as const, reason: 'incomplete response' };
        if (!check.ok) {
            console.warn(`[Chat] Reply withheld by output validation: ${check.reason}`);
            // One read-only retry handles empty/ungrounded first responses without asking the shopper
            // to repeat their question. Never replay an attempted cart mutation.
            if (!mayAddToCart && result.actions.length === 0 && result.cards.length === 0 && result.stats.searches === 0 && result.stats.modelRounds < CHAT_LIMITS.maxModelCallsPerTurn) {
                try {
                    const recovered = await runAssistant(provider, history, message, req.cart, false, true,
                        CHAT_LIMITS.maxModelCallsPerTurn - result.stats.modelRounds, session.lastSearch);
                    recovered.stats.modelRounds += result.stats.modelRounds;
                    recovered.stats.toolCalls += result.stats.toolCalls;
                    if (recovered.blockedReply) return finishBlocked(recovered.blockedReply, recovered.stats);
                    const recoveredCheck = validateAssistantOutput(recovered.text, outputContext(recovered, history, message));
                    if (recovered.ok && recoveredCheck.ok && !/\b(?:added|adding)\b/i.test(recovered.text)) {
                        result = recovered;
                        reply = recovered.text;
                        check = recoveredCheck;
                    } else if (recovered.cards.length > 0 || recovered.stats.searches > 0) result = recovered;
                } catch (err) {
                    console.warn('[Chat] Read-only recovery failed:', describeProviderError(err));
                }
            }
            // Prefer a verified catalogue answer to discarding a successful lookup because the model
            // invented a price/type, used stray quotes, or ran out of output tokens.
            if (!check.ok && result.actions.length === 0) {
                const fallback = result.cards.length > 0
                    ? 'Here are the catalog options I could verify. Please check their prices against your budget:\n' + result.cards.slice(0, 4)
                        .map(card => `- ${card.name} — ₹${card.price.toLocaleString('en-IN')}`).join('\n')
                    : result.stats.searches > 0 && result.stats.emptySearches === result.stats.searches
                        ? "I couldn't find an exact match for those filters. Would you like to adjust the budget, size or colour?" : '';
                const fallbackCheck = validateAssistantOutput(fallback, outputContext(result, history, message));
                if (fallbackCheck.ok) { reply = fallback; check = fallbackCheck; }
            }
            actions = [];
            staged = [];
            if (!check.ok) reply = CANNED.unsafeOutput;
        }
        outputValidated = check.ok;
    } else {
        actions = [];
        staged = [];
    }

    if (paymentDataShared) reply = `${CANNED.sensitiveData}\n\n${reply}`;

    await saveTurn(session, message, reply, false, staged, outputValidated ? result.found : undefined);
    recordTurnStats({ ...result.stats, blocked: !outputValidated && result.ok });
    const normalise = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const normalisedReply = normalise(reply);
    const mentionedCards = result.cards.filter(card => normalisedReply.includes(normalise(card.name)));
    const cards = outputValidated
        ? (mentionedCards.length > 0 ? mentionedCards : result.cards.length === 1 ? result.cards : [])
        : [];
    const suggestions = outputValidated && staged.length === 0 ? followUpSuggestions({
        emptySearch: result.stats.searches > 0 && result.stats.emptySearches === result.stats.searches && result.cards.length === 0,
        hasProducts: cards.length > 0,
        addedToCart: actions.length > 0,
        search: result.search,
    }) : [];
    return { ...base, reply, cards: cards.slice(0, 6), actions, suggestions, remainingTurns: remaining(),
        ...(cards.length > 0 && result.shopUrl ? { viewMoreUrl: result.shopUrl } : {}) };
};
