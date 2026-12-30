import { useEffect, useState } from "react";
import { useBlogsQuery } from "@/queries/blogs";
import { Button } from "@/components/ui/button";

type Key = {
  id: string;
  name: string;
  expiresAt: string;
  createBlogs: boolean;
  revokedAt: string | null;
  grants: Record<string, string[]> | null;
};
const scopes = [
  "blog:read",
  "drafts:read",
  "drafts:write",
  "posts:publish",
  "taxonomy:write",
  "authors:write",
  "media:attach",
  "blog:admin",
  "posts:write",
  "posts:trash",
  "posts:restore",
  "media:upload",
];

async function request(payload: unknown) {
  const res = await fetch("/api/agent-credentials", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    cache: "no-store",
  });
  if (!res.ok) throw Error();
  return (await res.json()).data;
}

export function AgentCredentials() {
  const [keys, setKeys] = useState<Key[]>([]);
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const [enrolled, setEnrolled] = useState(false);
  const [busy, setBusy] = useState(false);
  const { data: blogs, refetch: reloadBlogs } = useBlogsQuery({
    enabled: true,
  });
  useEffect(() => {
    request({ action: "list" })
      .then((rows) => {
        setKeys(rows);
        setEnrolled(true);
      })
      .catch(() => setError("Unable to load tokens."));
    const hide = () => setSecret("");
    window.addEventListener("pagehide", hide);
    return () => window.removeEventListener("pagehide", hide);
  }, []);
  async function mutate(payload: unknown) {
    if (busy) return;
    setError("");
    setBusy(true);
    setSecret("");
    try {
      const result = await request(payload);
      if (result.token) setSecret(result.token);
      setKeys(await request({ action: "list" }));
    } catch {
      setError("Check token settings and refresh the list before retrying.");
    } finally {
      setBusy(false);
    }
  }
  if (!enrolled) return null;
  return (
    <section className="ph-no-capture ph-mask my-6 space-y-3 px-4 text-sm">
      <h2 className="text-lg font-medium">API &amp; agents</h2>
      <p>
        Select the blogs and permissions this token needs. Publishing also
        requires both read permissions. Changes to tags, categories, authors and
        blog details are public and require blog:read and posts:publish in
        addition to their individual permission. Cover changes require
        drafts:write and media:attach.
      </p>
      {error && <p role="alert">{error}</p>}
      {secret && (
        <div className="ph-no-capture ph-mask space-y-2 rounded border p-3">
          <label>
            Copy this token now. It will only be shown once.
            <input
              type="password"
              autoComplete="off"
              readOnly
              className="ph-no-capture ph-mask w-full rounded border p-2 font-mono"
              onFocus={(e) => e.currentTarget.select()}
              value={secret}
            />
          </label>
          <Button type="button" onClick={() => setSecret("")}>
            Dismiss
          </Button>
          <Button
            type="button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(secret);
                setSecret("");
              } catch {
                setError("Select the token field and copy it manually.");
              }
            }}
          >
            Copy and hide
          </Button>
        </div>
      )}
      {keys
        .filter((k) => !k.revokedAt)
        .map((k) => (
          <div key={k.id} className="space-y-1 rounded border p-3">
            <strong>{k.name}</strong> · Expires{" "}
            {new Date(k.expiresAt).toLocaleString()}
            {k.createBlogs && <p>Account permission · Create blogs</p>}
            {Object.entries(k.grants ?? {}).map(([id, s]) => (
              <p key={id}>
                {blogs?.find((b) => b.id === id)?.title ?? id} · {s.join(", ")}
              </p>
            ))}
            <div className="flex gap-3">
              <button
                disabled={
                  busy ||
                  (!k.grants && !k.createBlogs) ||
                  Date.parse(k.expiresAt) <= Date.now()
                }
                onClick={() => {
                  if (
                    confirm(
                      "Replace this token now? The current token will immediately stop working."
                    )
                  )
                    void mutate({
                      action: "rotate",
                      id: k.id,
                      name: k.name,
                      createBlogs: k.createBlogs,
                      expiresAt: new Date(k.expiresAt).toISOString(),
                      grants: Object.entries(k.grants ?? {}).map(
                        ([blogId, scopes]) => ({ blogId, scopes })
                      ),
                    });
                }}
              >
                Rotate
              </button>
              <button
                disabled={busy}
                className="text-red-600"
                onClick={() => {
                  if (confirm("Revoke this token now?"))
                    void mutate({ action: "revoke", id: k.id });
                }}
              >
                Revoke
              </button>
            </div>
          </div>
        ))}
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          const grants = (blogs ?? [])
            .map((b) => ({ blogId: b.id, scopes: data.getAll(b.id) }))
            .filter((g) => g.scopes.length);
          const createBlogs = data.has("createBlogs");
          if (!grants.length && !createBlogs) {
            setError("Choose at least one permission.");
            return;
          }
          void mutate({
            action: "create",
            createBlogs,
            name: data.get("name"),
            expiresAt: new Date(
              Date.now() + Number(data.get("days")) * 86400000
            ).toISOString(),
            grants,
          });
        }}
      >
        <label>
          Token name{" "}
          <input
            required
            name="name"
            maxLength={80}
            className="rounded border p-2"
            placeholder="Editorial assistant"
          />
        </label>
        <label className="ml-3">
          Expires in{" "}
          <select name="days" defaultValue="30">
            {[1, 7, 30, 90, 365].map((d) => (
              <option value={d} key={d}>
                {d} days
              </option>
            ))}
          </select>
        </label>
        <p>
          <label>
            <input type="checkbox" name="createBlogs" /> Create blogs on this
            account (Pro). This grants no access to the new blog.
          </label>
        </p>
        <p>
          After creating a blog,{" "}
          <button
            type="button"
            className="underline"
            onClick={() => void reloadBlogs()}
          >
            refresh this list
          </button>
          , select it below and issue a new token with the permissions you want
          to grant.
        </p>
        {blogs?.map((b) => (
          <fieldset key={b.id} className="flex flex-wrap gap-3">
            <legend className="font-medium">
              {b.title} · {b.id.slice(0, 8)}
            </legend>
            {scopes.map((s) => (
              <label key={s}>
                <input type="checkbox" name={b.id} value={s} /> {s}
              </label>
            ))}
          </fieldset>
        ))}
        <Button disabled={busy || !!secret} type="submit">
          Create token
        </Button>
      </form>
    </section>
  );
}
