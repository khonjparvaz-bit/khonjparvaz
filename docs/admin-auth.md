# Admin authentication setup

The admin login API is served by the backend on the same origin as the site:

- `POST /api/admin/login`
- `GET /api/admin/me`
- `POST /api/admin/logout`

The username for the primary administrator is `khonjparvaz`. The backend compares passwords against an scrypt hash stored in the `ADMIN_PASSWORD_HASH` environment variable. Never commit a password or its hash to Git.

## Create a password hash

Run this from the repository root in an interactive terminal:

```sh
node backend/scripts/create-admin-password-hash.js
```

The password is entered without echo and must be at least 14 characters. The script prints one `ADMIN_PASSWORD_HASH=...` line. Copy that value directly into the hosting provider's secret environment-variable field. Do not paste it into source files, issue comments, or chat. After setting it in the hosting dashboard, restart or deploy the service only when explicitly approved.

Ensure `ADMIN_USERNAME` is set to `khonjparvaz`.

## Session behavior

The backend issues a random session token in an HttpOnly, SameSite=Strict cookie. In production the cookie also has the Secure attribute. Sessions expire after eight hours; the cookie has the same maximum age. Logout invalidates the server-side session and clears the cookie. The admin page checks the session on load, on focus, and once per minute.

Sessions are held in process memory in this version. A backend restart invalidates all active sessions. Persistent or multi-instance session storage should be added before running multiple backend instances.


## One-time browser setup

A first-time password can be prepared from the website without installing Node.js on the administrator's computer:

1. In the Render service's Environment settings, add a secret named `ADMIN_SETUP_TOKEN` with a randomly generated value of at least 32 characters. Do not reuse the admin password as this token.
2. Deploy the staging branch, then open `/admin/setup` on that service over HTTPS.
3. Enter the setup token and choose/confirm a password of at least 14 characters. The browser sends both only to the same-origin HTTPS backend.
4. Copy the generated `scrypt$...` hash from the page into a Render secret named `ADMIN_PASSWORD_HASH`.
5. Remove `ADMIN_SETUP_TOKEN` from Render and deploy again. The setup endpoint returns 409 once `ADMIN_PASSWORD_HASH` is configured.

The app deliberately does not save the password hash to its local filesystem: Render web-service filesystems are ephemeral unless a persistent disk is configured. This avoids pretending that a password entered in a web form is durably stored when it may disappear on restart or deploy. The setup page therefore prepares the hash, while Render remains the durable secret store.

The setup endpoint is available only while `ADMIN_PASSWORD_HASH` is absent, requires the separate high-entropy `ADMIN_SETUP_TOKEN`, enforces an eight-attempt rate limit per source IP window, checks the token with a timing-safe comparison, and never logs or returns the plaintext password.
