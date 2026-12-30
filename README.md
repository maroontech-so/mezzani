# Meza — Student meal support network

Meza is a Kenyan student meal-support network designed around privacy, fair allocation and financial accountability.

## Homepage

The canonical public homepage source is stored as gzip-compressed, Base64-encoded segments under `.source/`. This keeps source transfers reliable while preserving the complete standalone HTML document. The restoration script concatenates the ordered segments, validates the archive and generates the root `index.html`.

To restore the readable homepage locally:

```bash
python3 scripts/restore_homepage.py
```

This generates the root `index.html` from the canonical source artifact. The GitHub Actions workflow performs the same restoration on pushes to `main`.

## Run locally

After restoring the homepage:

```bash
python3 -m http.server 8080
```

Open http://localhost:8080.

The homepage uses Google Fonts and Tailwind CSS from CDNs, so those assets require an internet connection.

## Scope and launch notes

This repository currently contains the public homepage prototype. Student authentication, KYC, donation collection, allocation, wallets and payouts are not connected to production services.

Do not represent demo screens or preview notices as live payment functionality. Before launch, connect all displayed impact and financial figures to reconciled backend records and complete the required privacy, security and operational reviews.
