(() => {
  const form = document.querySelector("form");
  const fields = form.querySelector("fieldset");
  const status = form.querySelector("output");
  const { enabled, hideShorts, blockedPhrases, allowedPhrases } = form.elements;

  function phrasesFrom(text) {
    return text.split("\n").map(line => line.trim()).filter(Boolean);
  }

  async function loadSettings() {
    try {
      const stored = await chrome.storage.local.get(longformStorageKey);
      const settings = readLongformSettings(stored[longformStorageKey]);
      enabled.checked = settings.enabled;
      hideShorts.checked = settings.hideShorts;
      blockedPhrases.value = settings.blockedPhrases.join("\n");
      allowedPhrases.value = settings.allowedPhrases.join("\n");
      fields.disabled = false;
    } catch {
      status.textContent = "Couldn’t load settings.";
    }
  }

  form.addEventListener("input", () => { status.textContent = ""; });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (fields.disabled) return;
    const settings = {
      enabled: enabled.checked,
      hideShorts: hideShorts.checked,
      blockedPhrases: phrasesFrom(blockedPhrases.value),
      allowedPhrases: phrasesFrom(allowedPhrases.value),
    };
    fields.disabled = true;
    try {
      await chrome.storage.local.set({ [longformStorageKey]: settings });
      status.textContent = "Saved";
    } catch {
      status.textContent = "Couldn’t save settings.";
    } finally {
      fields.disabled = false;
    }
  });

  void loadSettings();
})();
