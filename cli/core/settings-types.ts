// Shared contract for Tyr's user settings (PLANNING.md 2.7).
//
// tyr.json is Tyr's *detection snapshot*: what `tyr init` found. Settings are
// the user's *preferences*: what Tyr should do about it. They resolve from
// layers, lowest precedence first:
//
//   default  <  global (~/.config/tyr/config.json)  <  project (.tyr/settings.json)  <  env (TYR_*)
//
// This module is pure (no I/O). Each layer's loader produces a SettingsPatch;
// the resolver deep-merges them over DEFAULT_SETTINGS.

export type Severity = "info" | "warning" | "error";
export const SEVERITIES: readonly Severity[] = ["info", "warning", "error"];

/** How far the reviewing agent may go: read only, propose patches, or edit files. */
export type AgentPermission = "read-only" | "suggest" | "edit";
export const AGENT_PERMISSIONS: readonly AgentPermission[] = ["read-only", "suggest", "edit"];

/**
 * How Tyr corrects a live Claude Code session (cli/agents/coordinate.ts):
 *   off      never answer hooks; only observe
 *   context  add pending problems to the session's context (prompt, tool result, session start)
 *   block    also hold Claude's Stop while serious problems are pending (a bounded number of times)
 */
export type CorrectMode = "off" | "context" | "block";
export const CORRECT_MODES: readonly CorrectMode[] = ["off", "context", "block"];

export interface TyrSettings {
    /** Which detected commands Tyr runs as checks. */
    checks: {
        build: boolean;
        test: boolean;
        lint: boolean;
        format: boolean;
        typecheck: boolean;
    };
    /** Findings below this severity are not reported. */
    severity: { threshold: Severity };
    agent: { permission: AgentPermission };
    /** Tyr's own agents (cli/agents/). */
    agents: {
        /** Whether and how Tyr feeds problems back into a running Claude Code session. */
        correct: CorrectMode;
    };
    /** What runs after each check pass (cli/engine/review.ts). */
    review: {
        /** Heuristic review of the working-tree diff: secrets, deleted tests, risky patterns. */
        diff: boolean;
        /** Model review of the diff against CLAUDE.md / README. Costs API calls; off by default. */
        llm: boolean;
    };
    notifications: {
        /** Where news is sent: "terminal", "desktop", "slack", "webhook" or "webhook:https://…". */
        targets: string[];
        /** The background process keeps quiet about anything below this. */
        minSeverity: Severity;
        /** URL behind the "slack" target. Secret: whoever has it can post to the channel. */
        slackWebhook: string | null;
        /** URL behind the bare "webhook" target. Secret, for URLs that carry a token. */
        webhook: string | null;
    };
    ai: {
        /** Model id used for reviews. */
        model: string;
        /** API key. Secret: only the global file and env may set it. */
        apiKey: string | null;
    };
}

export const DEFAULT_SETTINGS: TyrSettings = {
    checks: { build: true, test: true, lint: true, format: false, typecheck: true },
    severity: { threshold: "warning" },
    agent: { permission: "suggest" },
    agents: { correct: "context" },
    review: { diff: true, llm: false },
    notifications: { targets: ["terminal"], minSeverity: "info", slackWebhook: null, webhook: null },
    ai: { model: "claude-opus-5-5", apiKey: null },
};

export type DeepPartial<T> = {
    [K in keyof T]?: T[K] extends readonly unknown[] ? T[K] : T[K] extends object ? DeepPartial<T[K]> : T[K];
};

/** One layer's contribution: any subset of TyrSettings. */
export type SettingsPatch = DeepPartial<TyrSettings>;

export type SettingsLayer = "default" | "global" | "project" | "env";

export type SettingValueType = "boolean" | "enum" | "string" | "string-list" | "nullable-string";

export interface SettingKeySpec {
    /** Dotted path into TyrSettings, e.g. "checks.test". */
    key: string;
    type: SettingValueType;
    /** Allowed values for "enum". */
    values?: readonly string[];
    /** Environment variable that overrides it. */
    env: string;
    /** Secrets are masked on display and may not live in the committed project file. */
    secret?: boolean;
    description: string;
}

/** Every user-settable key. Single source of truth for get/set, env and validation. */
export const SETTING_KEYS: readonly SettingKeySpec[] = [
    { key: "checks.build", type: "boolean", env: "TYR_CHECKS_BUILD", description: "Run the detected build command" },
    { key: "checks.test", type: "boolean", env: "TYR_CHECKS_TEST", description: "Run the detected test command" },
    { key: "checks.lint", type: "boolean", env: "TYR_CHECKS_LINT", description: "Run the detected linter" },
    { key: "checks.format", type: "boolean", env: "TYR_CHECKS_FORMAT", description: "Run the detected formatter check" },
    { key: "checks.typecheck", type: "boolean", env: "TYR_CHECKS_TYPECHECK", description: "Run the detected type checker" },
    { key: "severity.threshold", type: "enum", values: SEVERITIES, env: "TYR_SEVERITY", description: "Lowest severity that gets reported" },
    { key: "agent.permission", type: "enum", values: AGENT_PERMISSIONS, env: "TYR_AGENT_PERMISSION", description: "What the reviewing agent may do" },
    {
        key: "agents.correct",
        type: "enum",
        values: CORRECT_MODES,
        env: "TYR_AGENTS_CORRECT",
        description: "Feed problems back into Claude Code: off, context (add to its context) or block (also hold its Stop)",
    },
    { key: "review.diff", type: "boolean", env: "TYR_REVIEW_DIFF", description: "Review the working-tree diff for secrets, deleted tests and risky patterns" },
    {
        key: "review.llm",
        type: "boolean",
        env: "TYR_REVIEW_LLM",
        description: "Ask the model to review the diff on Claude Code Stop and on commit (needs ai.apiKey)",
    },
    { key: "notifications.targets", type: "string-list", env: "TYR_NOTIFY", description: "Comma-separated notification targets" },
    {
        key: "notifications.minSeverity",
        type: "enum",
        values: SEVERITIES,
        env: "TYR_NOTIFY_MIN_SEVERITY",
        description: "Lowest severity the background process notifies about",
    },
    {
        key: "notifications.slackWebhook",
        type: "nullable-string",
        env: "TYR_SLACK_WEBHOOK",
        secret: true,
        description: 'Slack incoming webhook URL for the "slack" target (global config or env only)',
    },
    {
        key: "notifications.webhook",
        type: "nullable-string",
        env: "TYR_WEBHOOK",
        secret: true,
        description: 'URL for the "webhook" target (global config or env only)',
    },
    { key: "ai.model", type: "string", env: "TYR_MODEL", description: "Model used for reviews" },
    { key: "ai.apiKey", type: "nullable-string", env: "TYR_API_KEY", secret: true, description: "API key (global config or env only)" },
];

export function findSettingKey(key: string): SettingKeySpec | undefined {
    return SETTING_KEYS.find((spec) => spec.key === key);
}

export type ParseResult = { ok: true; value: unknown } | { ok: false; error: string };

/**
 * The spelling of an empty list for "string-list" keys, in every layer that
 * parses text: `TYR_NOTIFY=none` and `tyr config set notifications.targets
 * none` both mean `[]`. An explicit word is needed because an environment
 * variable set to "" means "unset" (see env-settings.ts); on the command line
 * "" is accepted as well, since there it can only mean "empty".
 */
export const EMPTY_LIST_TOKEN = "none";

/**
 * Parse a string (from the command line or an env var) into the key's typed value.
 *
 * Lists: "a, b" -> ["a", "b"] (blank entries dropped); "none" (any case) or
 * "" -> []. Text that is not blank yet yields no entries (",", " , ") is an
 * error rather than a silent [], since it is almost certainly a mistake.
 */
export function parseSettingValue(spec: SettingKeySpec, raw: string): ParseResult {
    const text = raw.trim();
    switch (spec.type) {
        case "boolean": {
            const lower = text.toLowerCase();
            if (["true", "1", "yes", "on"].includes(lower)) return { ok: true, value: true };
            if (["false", "0", "no", "off"].includes(lower)) return { ok: true, value: false };
            return { ok: false, error: `${spec.key} must be true or false, got "${raw}"` };
        }
        case "enum":
            if (spec.values?.includes(text)) return { ok: true, value: text };
            return { ok: false, error: `${spec.key} must be one of ${spec.values?.join(", ")}, got "${raw}"` };
        case "string":
            if (text === "") return { ok: false, error: `${spec.key} must not be empty` };
            return { ok: true, value: text };
        case "nullable-string":
            return { ok: true, value: text === "" ? null : text };
        case "string-list": {
            if (text === "" || text.toLowerCase() === EMPTY_LIST_TOKEN) return { ok: true, value: [] };
            const items = text
                .split(",")
                .map((s) => s.trim())
                .filter((s) => s !== "");
            if (items.length === 0) {
                return { ok: false, error: `${spec.key} has no entries in "${raw}" (use "${EMPTY_LIST_TOKEN}" for an empty list)` };
            }
            return { ok: true, value: items };
        }
    }
}

/** Check an already-typed value (e.g. from a JSON file) against the key's type. */
export function checkSettingValue(spec: SettingKeySpec, value: unknown): string | null {
    switch (spec.type) {
        case "boolean":
            return typeof value === "boolean" ? null : `${spec.key} must be a boolean`;
        case "enum":
            return typeof value === "string" && spec.values?.includes(value) ? null : `${spec.key} must be one of ${spec.values?.join(", ")}`;
        case "string":
            return typeof value === "string" && value.trim() !== "" ? null : `${spec.key} must be a non-empty string`;
        case "nullable-string":
            return value === null || typeof value === "string" ? null : `${spec.key} must be a string or null`;
        case "string-list":
            return Array.isArray(value) && value.every((v) => typeof v === "string") ? null : `${spec.key} must be an array of strings`;
    }
}

export function getAtPath(obj: unknown, key: string): unknown {
    let cur: unknown = obj;
    for (const part of key.split(".")) {
        if (cur === null || typeof cur !== "object") return undefined;
        cur = (cur as Record<string, unknown>)[part];
    }
    return cur;
}

/** Returns a copy of `obj` with `key` set to `value`, creating intermediate objects. */
export function setAtPath<T extends object>(obj: T, key: string, value: unknown): T {
    const parts = key.split(".");
    const root: Record<string, unknown> = structuredClone(obj) as Record<string, unknown>;
    let cur = root;
    for (const part of parts.slice(0, -1)) {
        const next = cur[part];
        if (next === null || typeof next !== "object" || Array.isArray(next)) cur[part] = {};
        cur = cur[part] as Record<string, unknown>;
    }
    cur[parts[parts.length - 1]] = value;
    return root as T;
}

/** Returns a copy of `obj` without `key`; empty parent objects are pruned. */
export function unsetAtPath<T extends object>(obj: T, key: string): T {
    const root = structuredClone(obj) as Record<string, unknown>;
    const parts = key.split(".");
    const chain: Record<string, unknown>[] = [root];
    for (const part of parts.slice(0, -1)) {
        const next = chain[chain.length - 1][part];
        if (next === null || typeof next !== "object") return root as T;
        chain.push(next as Record<string, unknown>);
    }
    delete chain[chain.length - 1][parts[parts.length - 1]];
    for (let i = chain.length - 1; i > 0; i--) {
        if (Object.keys(chain[i]).length === 0) delete chain[i - 1][parts[i - 1]];
    }
    return root as T;
}

/**
 * Validate a raw JSON object as a SettingsPatch: keeps only known keys with
 * valid values. Unknown keys and bad values become warnings, never errors, so
 * one typo does not disable every other setting.
 */
export function sanitizePatch(raw: unknown, source: string): { patch: SettingsPatch; warnings: string[] } {
    const warnings: string[] = [];
    let patch: SettingsPatch = {};
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        return { patch, warnings: [`${source}: settings must be a JSON object`] };
    }
    for (const spec of SETTING_KEYS) {
        const value = getAtPath(raw, spec.key);
        if (value === undefined) continue;
        const problem = checkSettingValue(spec, value);
        if (problem !== null) warnings.push(`${source}: ${problem}; ignored`);
        else patch = setAtPath(patch, spec.key, value);
    }
    for (const key of leafKeys(raw)) {
        if (!findSettingKey(key)) warnings.push(`${source}: unknown setting "${key}"; ignored`);
    }
    return { patch, warnings };
}

/** Dotted paths of every non-object value in `obj` (arrays count as values). */
export function leafKeys(obj: unknown, prefix = ""): string[] {
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return prefix ? [prefix] : [];
    return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) => leafKeys(v, prefix ? `${prefix}.${k}` : k));
}
