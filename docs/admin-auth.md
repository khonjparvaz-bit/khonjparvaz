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
