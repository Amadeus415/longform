# Security

Please report vulnerabilities privately through [GitHub's security advisory form](https://github.com/Amadeus415/longform/security/advisories/new), not in a public issue. Include the steps to reproduce it and what an attacker could do. Fixes go to the latest version on `main`.

## If you host Longform

- **Sign-in is off by default,** so it works on your own computer with no setup. Before you put a server online, set `APP_PASSWORD` or Google sign-in. Otherwise anyone who finds it can use it, and your bandwidth.
- Set `SESSION_SECRET` to a long random value (`openssl rand -hex 32`).
- Set `TRUST_PROXY` only when the server is behind a proxy. Otherwise callers can fake their IP address and avoid rate limits.
- `YOUTUBE_COOKIE` and `YTDLP_COOKIES_B64` give access to a Google account. Use a separate account for them, and never commit them.
