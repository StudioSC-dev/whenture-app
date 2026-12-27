# 0004: Sign in through our own server, with our own session

Date: 2026-12-19. Status: accepted.

## Problem

The cloud build's web app finished the sign-in itself: it exchanged the code in the browser as a public client and kept the ID token in the tab. A sign-in service that wants a client secret can't work that way, because a browser can't keep one. The session also ended with the ID token, after about an hour, and closing the app ended it at once.

## Decision

The API does the exchange, in the cloud profile only, and gives each browser its own session.

- **Three routes** under `/v1/auth/`: `GET sign-in` sends the browser to the sign-in service, `GET callback` finishes, `POST sign-out` ends the session. The web app only opens them. It never sees a code, a secret or a token.
- **A `SignIn` port** with one adapter, `oidc-sign-in`: standard OpenID Connect with the code flow, PKCE (S256), `state`, `nonce` and a client secret, for any issuer with a discovery document. Only the issuer and the subject are kept. Every token is dropped.
- **An opaque session.** The cookie `__Host-session` holds 32 random bytes. `app.auth_session` holds their SHA-256 and points at the identity that signed in, so removing a sign-in method ends its sessions. A session ends 30 days after its last renewal and never later than 180 days after the sign-in. Renewal is one small database update a day, and the cookie doesn't change.
- **Writes with the cookie need our own `Origin`.** `SameSite=Lax` alone lets other subdomains of the same domain through.
- **Bearer tokens still work** in both profiles, and win when both are sent.
- **The first sign-in creates nobody.** An account we don't know goes back to the sign-in screen with a message. Travelers are added by us.

## Two exceptions to our rules

- **Third-party calls inside a request.** The rule is to queue a job for anything slow. A sign-in can't be queued: the browser waits for the answer. So the sign-in route reads the discovery document, and the callback reads it again, exchanges the code and reads the keys. Each request has a 5 second limit, body included, and follows no redirect. Every other request uses only our own database.
- **Sign-out has no `Idempotency-Key`.** Every other write carries one. Ending a session twice is the same as ending it once, so there is nothing to protect.

## Rejected

- **Keep the exchange in the browser:** it can't hold a secret, and the session can't outlive the ID token.
- **Keep the ID token as the session:** it lasts about an hour and can't be ended early.
- **Keep the service's refresh token:** a long-lived secret per person to store, with the service's own expiry rules.
- **A signed cookie with no table:** it can't be ended from the server, so sign-out on a lost phone would do nothing.
- **A 15 minute access token and a rotating refresh token in cookies** (the earlier sketch): for one origin it does the same as one opaque value, and two requests at once can race to rotate.
- **A new cookie at each renewal:** answers that arrive late or get lost could undo a newer one. The value is new at every sign-in, which is what stops a planted cookie.
- **Sign or encrypt the attempt cookie:** it holds only that browser's own one-time values. `__Host-` stops another subdomain from planting it, and `HttpOnly` hides it from scripts.
- **A job that deletes expired sessions:** it would keep the database awake. They are deleted during sign-ins.

## Known limits

- **Two codes for one sign-in.** If the same browser delivered two different valid codes for one attempt at the same moment, it would get two sessions, both for the person who signed in. Preventing that needs a table of attempts on the server.
- **Sign-out and a request at the same moment.** A request that is being checked while sign-out runs may still finish. Later requests don't.
- **Opening an unfinished search's address wakes that search.** Another site can make a traveler's browser do it, but it only runs the search its owner asked for. It creates nothing new, and the other site can't read the answer. Polls start runs on purpose (`0003-place-lookups-on-demand.md`).

## Costs

- A cookie request reads the database once to find the user, as a bearer request already did.
- The API has three more settings, required under `cloud`: `APP_ORIGIN`, `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`.
- Anybody can send a well-formed made-up cookie and cost us one index read. Rate limits are a deployment concern.
