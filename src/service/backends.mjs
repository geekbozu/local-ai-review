// Which backend, and which model on it.
//
// The service owns the backends: addresses and keys are the deployment's, and a repository names a model, never a place.
// A name carries the backend in front of it — `swap/qwen4` — and a bare name means the deployment's default backend,
// which is the shape the owner sets once in the UI and never repeats.
//
// Resolution failure is not a review failure. A repository that names a backend the deployment does not have is a
// configuration mistake on the service side, so nothing is posted and the pull request never learns: the reason goes to
// the log and the admin state.

export function resolveModel({ settings, model }) {
  const named = model === undefined || model === null ? "" : String(model).trim();
  if (!named) return { ok: false, reason: "no model: set one in service.json or in the repository's .ai-review.json" };

  const slash = named.indexOf("/");
  const prefix = slash > 0 ? named.slice(0, slash) : null;
  const bare = slash > 0 ? named.slice(slash + 1) : named;

  const backendName = prefix ?? settings.defaultBackend;
  if (!backendName) {
    return { ok: false, reason: `model ${JSON.stringify(named)} names no backend and no defaultBackend is configured` };
  }
  const backend = settings.backends?.[backendName];
  if (!backend) {
    return { ok: false, reason: `model ${JSON.stringify(named)} names backend ${JSON.stringify(backendName)}, which is not configured` };
  }
  if (!bare) return { ok: false, reason: `model ${JSON.stringify(named)} names a backend but no model` };

  return {
    ok: true,
    // The name the review asks the backend for, without the prefix: the prefix addressed a place, not a model.
    model: bare,
    backend: { name: backendName, ...backend },
    // What the review container is told. These replace the environment the deployment used to need.
    env: {
      AI_REVIEW_MODEL: bare,
      AI_REVIEW_BASE_URL: backend.baseUrl || "",
      AI_REVIEW_API_KEY: backend.key || "",
      AI_REVIEW_LOADER: backend.type,
    },
  };
}
