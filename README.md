# Meza — Student meal support network

Meza is a Kenyan student meal-support network designed around privacy, fair allocation and financial accountability.

## Homepage

The root `index.html` is the canonical public homepage. The three locally hosted photographs used by the page are kept in the repository root:

- `students image.jpeg` — hero background.
- `food.jpeg` — campus meal story.
- `food-clean.jpeg` — meal-support process feature.

Keep these asset filenames stable unless you also update their references in `index.html`.

## Run locally

From the repository root:

```bash
python3 -m http.server 8080
```

Open http://localhost:8080.

The page uses Google Fonts and Tailwind CSS from CDNs, so those assets require an internet connection. The photographs are served directly from this repository.

## Deploy on Render

Create a **Static Site** connected to this repository:

- Branch: `main`
- Build command: leave empty
- Publish directory: `.`

The included `render.yaml` describes this configuration. The homepage is plain HTML and does not require a build step.

## Scope and launch notes

This repository currently contains the public homepage prototype. Student authentication, KYC, donation collection, allocation, wallets and payouts are not connected to production services.

Do not represent demo screens or preview notices as live payment functionality. Before launch, connect all displayed impact and financial figures to reconciled backend records and complete the required privacy, security and operational reviews.
