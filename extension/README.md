# Longform for YouTube

Longform hides Shorts and filters video titles on desktop YouTube. It runs locally with no AI, account setup, or server.

## Install in Helium

1. Open `chrome://extensions` in Helium or choose **Manage extensions** from the extensions menu.
2. Turn on **Developer mode**, choose **Load unpacked**, and select this `extension` folder (the one containing `manifest.json`).
3. Refresh any open YouTube tabs. Open **Longform for YouTube** from the extensions menu to edit your filters.

## Filters

- **Hide YouTube Shorts** hides Shorts cards and shelves on Home, Subscriptions, Search, and watch-page recommendations, and hides the Shorts navigation entry. Short regular videos and direct Shorts links still work.
- **Block phrases** starts with a small editable list. Matching ignores case and uses whole words, so `clip` matches “Best clip” and leaves “Eclipse” visible.
- **Allow phrases** makes exceptions to block phrases. The Shorts switch controls Shorts separately.
- To pause the extension, turn off **Enable filtering** and choose **Save settings**. Saves apply to open YouTube tabs.

The extension saves settings in your local browser profile and makes no network requests of its own. It needs access to YouTube pages to find and hide matching cards.
