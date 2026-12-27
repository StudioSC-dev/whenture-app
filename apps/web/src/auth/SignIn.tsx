import { type FormEvent, useState } from "react";
import { Button, Input, Label, TextField } from "react-aria-components";
import { tokenStore } from "./token-store.ts";

/** Development sign-in: paste a bearer from `pnpm --filter @whenture/api dev:token`. */
export function SignIn() {
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-4 p-6">
      <h1 className="text-2xl font-semibold text-ink">Sign in</h1>
      <p className="text-ink-dim">
        Development sign-in. Paste a bearer token from the API's dev:token command. It is kept in
        memory only and is gone when the page reloads.
      </p>
      <DevBearerForm />
    </main>
  );
}

/** The bearer paste control, shared by the home sign-in and the cloud build's dev sign-in. */
export function DevBearerForm() {
  const [value, setValue] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const token = value.trim();
    if (token) tokenStore.set(token);
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      <TextField value={value} onChange={setValue} className="flex flex-col gap-1">
        <Label className="text-ink-soft">Bearer token</Label>
        <Input
          type="password"
          autoComplete="off"
          spellCheck={false}
          className="rounded-md border border-border-strong bg-surface px-3 py-2 text-ink"
        />
      </TextField>
      <Button type="submit" className="rounded-md bg-ink px-4 py-2 text-surface hover:bg-ink-hover">
        Sign in
      </Button>
    </form>
  );
}
