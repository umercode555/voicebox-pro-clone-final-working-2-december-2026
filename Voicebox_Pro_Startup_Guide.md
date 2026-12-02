# Voicebox Pro — Startup Guide

Follow this every time you want to use Voicebox Pro. Takes ~5-10 min.

## Before you start
- Get a Hugging Face token once, reuse forever: https://huggingface.co/settings/tokens → "New token" → type "read" → create → copy it.
- Keep that token somewhere safe (notes app). You'll paste it into the notebook each session, or better, save it as a Colab secret (see note at bottom).

## Every session, do this in order:

### 1. Open the notebook
Open `Voicebox_Pro_Colab_Backend_fixed.ipynb` in Google Colab.

### 2. Fresh runtime
`Runtime` → `Disconnect and delete runtime`. Confirm.

This wipes any leftover broken state from last time. Skipping this is the #1 cause of weird errors.

### 3. Reconnect
Click `Connect` (top right). Wait for green checkmark and RAM/Disk bars to appear.

### 4. Run the install cell (Cell 1)
Click into the first code cell (the one with `pip install` lines). Press Shift+Enter, or click the ▶ play button.

Wait for it to finish — takes 1-3 min. You'll see red `ERROR: pip's dependency resolver...` text — **that's normal, ignore it.** Only stop if you see `❌` or the cell fails to finish with `chatterbox installed at ...` printed at the bottom.

### 5. Restart the runtime (required — do not skip)
`Runtime` → `Restart session`. Confirm.

This step is required once, right after the install cell. If you skip it, the notebook will crash with numpy/transformers errors later.

### 6. Run the patch cell (Cell 2)
This is the cell right after the restart instructions — it edits `tts_turbo.py`. Run it. Should print `✅ Patched tts_turbo.py`.

### 7. Add your Hugging Face token (Cell 3 — insert if not already there)
Hugging Face now requires login to download the model, even though it's free. Add a cell right before "Loading Chatterbox Turbo" with:

```python
from huggingface_hub import login
login(token="hf_YOUR_TOKEN_HERE")
```

Paste your real token in place of `hf_YOUR_TOKEN_HERE`. Run it.

### 8. Run the model load cell
This is the cell starting with `import torch` / `Loading Chatterbox Turbo on...`. Run it. First time ever, it downloads ~2GB of model files (a few minutes). After that it's cached and loads in seconds.

Wait for `Model ready.` to print.

### 9. Run the last cell (Gradio server)
This launches the server and prints a link like:
```
https://xxxxx.gradio.live
```

### 10. Connect from your Mac
Copy that link. In Terminal on your Mac:

```
export CHATTERBOX_ENDPOINT="https://xxxxx.gradio.live"
python3 server.py
```

You're now ready to work.

## Notes for next time
- That gradio.live link changes every session — always re-copy and re-export it.
- If anything errors out mid-way, don't try to patch around it — go back to step 2 (fresh runtime) and run the cells in order again.
- Never skip step 5 (restart after install).

## Optional upgrade: skip pasting your token every time
1. In Colab, click the 🔑 (key) icon in the left sidebar.
2. Add a new secret named `HF_TOKEN`, paste your token as the value, toggle "Notebook access" on.
3. Replace step 7's cell with:
```python
from huggingface_hub import login
from google.colab import userdata
login(token=userdata.get('HF_TOKEN'))
```
Now your token never appears as plain text in the notebook.
