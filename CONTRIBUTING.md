# Contributing to Longform

Thanks for helping. Bug reports, ideas, and pull requests are all welcome.

## Set up

You need Node 24 or newer. `yt-dlp` is only needed for Audio mode.

```sh
git clone https://github.com/Amadeus415/longform.git
cd longform
npm install
npm run dev        # app on http://localhost:5173, API on :8787
```

You don't need a `.env` file, an API key, or an account. Your data goes in `./data`, which git ignores.

Before you open a pull request, run what CI runs:

```sh
npm run typecheck && npm test && npm run build
```

The tests need no network and no keys.

## Where things are

| Folder | What it holds |
| --- | --- |
| `src/lib` | Feed logic: rules, ranking, sync, player. Most of it is plain functions with tests. |
| `src/views` | The screens, in React. All styles are in `src/styles.css`. |
| `server` | The Hono API: YouTube and news fetching, the AI judge, accounts, SQLite. |
| `extension` | A separate browser extension. See its [README](extension/README.md). |
| `ios`, `android` | Capacitor wrappers around the same web app. |

## Good first contributions

- **Starter packs:** add a channel or a pack in [`src/lib/starter.ts`](src/lib/starter.ts). Channels need their `UC…` ID and should mostly publish long, substantial videos.
- **Filter mistakes:** if a good video was hidden or a bad one got through, open an issue with its link and the reason the app gave. A fix belongs in [`src/lib/filter.ts`](src/lib/filter.ts), with a test.
- **Judge benchmark:** add labelled videos to [`real-youtube-benchmark.json`](test/fixtures/real-youtube-benchmark.json).

## What fits

Longform is meant to be finished, not scrolled. Changes are most likely to be merged when they:

- keep the feed finite, with no autoplay queues, streaks, or engagement tricks
- keep every hidden video visible, with its reason
- work without an API key, or say clearly what a key adds
- add as little as possible: a new setting or dependency needs a strong reason

For anything large, please open an issue first so we can agree on the approach. Keep each pull request to one idea.

If you use an npm mirror, check that `package-lock.json` still points to `registry.npmjs.org`. CI fails if it doesn't.

Contributions are released under the [MIT License](LICENSE).
