// Model providers for a pi-based agent, as learned by benching (2026-11): which models a local server has, the
// context each really gets, and the pi models.json entries that make pi send the right settings.

/** The models an Ollama server has ([] if it does not answer). */
export async function ollamaModels(url = "http://127.0.0.1:11434") {
  try {
    const r = await fetch(url + "/api/tags", { signal: AbortSignal.timeout(3000) });
    return (await r.json()).models.map((m) => m.name);
  } catch { return []; }
}

/**
 * The context window Ollama gives a model: its num_ctx if set, else its trained length, capped at 32k for GGUF
 * (llama.cpp runner) models; MLX/safetensors models get their full length. A pi config that claims more than this
 * makes pi overfill the window and the model loses the start of the task.
 */
export async function ollamaContext(name, url = "http://127.0.0.1:11434", ggufCap = 32768) {
  try {
    const r = await fetch(url + "/api/show", { method: "POST", body: JSON.stringify({ model: name }), signal: AbortSignal.timeout(10000) });
    const j = await r.json();
    const set = /num_ctx\s+(\d+)/.exec(j.parameters ?? "");
    if (set) return Number(set[1]);
    const trained = Object.entries(j.model_info ?? {}).find(([k]) => k.endsWith(".context_length"))?.[1] ?? ggufCap;
    return j.details?.format === "gguf" ? Math.min(trained, ggufCap) : trained;
  } catch { return ggufCap; }
}

/**
 * What pi needs to know of an Ollama model, from Ollama itself: its real window (ollamaContext), whether it can think
 * and whether it reads images. 2026-12-04: without `reasoning` pi treats a model as one that cannot think and allows
 * only thinking "off" (agentbox ran Inkling 2 Mini without thinking, while the benches, which set it, ran it at high);
 * without "image" in `input` pi never sends it a picture. null when Ollama does not answer.
 */
export async function ollamaModelInfo(name, url = "http://127.0.0.1:11434", ggufCap = 32768) {
  try {
    const r = await fetch(url + "/api/show", { method: "POST", body: JSON.stringify({ model: name }), signal: AbortSignal.timeout(10000) });
    const j = await r.json();
    const caps = j.capabilities ?? [];
    return { contextWindow: await ollamaContext(name, url, ggufCap), reasoning: caps.includes("thinking"), images: caps.includes("vision") };
  } catch { return null; }
}

/** One pi models.json entry for an Ollama model, from ollamaModelInfo's answer (or just the id). */
export function piOllamaModel(id, { contextWindow, reasoning, images } = {}) {
  return { id, ...(contextWindow ? { contextWindow } : {}), ...(reasoning ? { reasoning: true } : {}), ...(images ? { input: ["text", "image"] } : {}) };
}

/**
 * The model a short name means, among a pi config's providers: "provider/id" as is, an id without its provider, or a
 * part of one when only one model has it ("nvfp4", "iq3", "flash"). { model } or { error } with the candidates.
 */
export function resolveModel(name, providers) {
  const all = Object.entries(providers ?? {}).flatMap(([p, v]) => (v.models ?? []).map((m) => `${p}/${m.id}`));
  const q = String(name ?? "").trim();
  if (!q) return { error: "no model given" };
  if (all.includes(q)) return { model: q };
  const exactId = all.filter((m) => m.slice(m.indexOf("/") + 1) === q);
  if (exactId.length === 1) return { model: exactId[0] };
  const low = q.toLowerCase();
  const parts = all.filter((m) => m.slice(m.indexOf("/") + 1).toLowerCase().includes(low));   // the id, not "ollama/"
  if (parts.length === 1) return { model: parts[0] };
  // a whole part of the name beats a piece of one: "iq3" is inkling-2-mini:26b-a5b-iq3, not ...GGUF:IQ3_S
  const whole = parts.filter((m) => m.slice(m.indexOf("/") + 1).toLowerCase().split(/[:/.-]/).includes(low));
  if (whole.length === 1) return { model: whole[0] };
  if (parts.length > 1) return { error: `"${q}" could be ${parts.join(", ")}: give more of the name` };
  return { error: `no model matches "${q}"; the models: ${all.join(", ")}` };
}

/**
 * pi models.json providers. DeepSeek through a loopback proxy (deepseek.mjs): model "flash" follows pi's --thinking
 * (off, high, max: thinkingFormat "deepseek" and a level map, else pi treats it as a non-reasoning model and only
 * allows "off"); flash-max/high/off fix the effort in the proxy.
 */
export function piProviders({ ollamaUrl = "http://127.0.0.1:11434", ollama = [], contexts = {}, info = {}, deepseekPort = 8096 } = {}) {
  return {
    ollama: {
      api: "openai-completions", apiKey: "ollama", baseUrl: ollamaUrl + "/v1",
      compat: { supportsStore: false, supportsStrictMode: false },
      models: ollama.map((id) => piOllamaModel(id, { ...(info[id] ?? {}), ...(contexts[id] ? { contextWindow: contexts[id] } : {}) })),
    },
    deepseek: {
      api: "openai-completions", apiKey: "proxy", baseUrl: `http://127.0.0.1:${deepseekPort}/v1`,
      compat: { supportsStore: false, supportsStrictMode: false, thinkingFormat: "deepseek", supportsReasoningEffort: true,
        requiresReasoningContentOnAssistantMessages: true },
      models: [
        { id: "flash", reasoning: true, contextWindow: 1000000, maxTokens: 131072,
          thinkingLevelMap: { minimal: null, low: null, medium: null, high: "high", xhigh: null, max: "max" } },
        ...["flash-max", "flash-high", "flash-off"].map((id) => ({ id, reasoning: false, contextWindow: 1000000, maxTokens: 131072 })),
      ],
    },
  };
}

/**
 * pi matches an unknown model id to a similar one without a word (2026-11-25: deepseek/flash ran as flash-off when
 * the config lacked it). Returns an error message when `provider/id` is not in the config's providers, else null.
 */
export function unknownModel(providers, model) {
  const i = model.indexOf("/");
  const p = model.slice(0, i), id = model.slice(i + 1);
  const known = providers[p]?.models?.map((m) => m.id);
  if (!known) return null;
  return known.includes(id) ? null : `${model} is not a known model; ${p} has: ${known.join(", ") || "none"}`;
}
