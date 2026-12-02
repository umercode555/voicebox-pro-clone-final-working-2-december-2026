# Voicebox Pro — setup (fresh machine / after deleting the project)

A Python **venv** is a folder of machine-specific binaries — it can't be
zipped and moved. `requirements.txt` is what lets you recreate it in one
command. Do this once:

```bash
cd voicebox-pro
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
```

Then every time you come back (see `RESTART_CHECKLIST.md` for the Colab side):

```bash
cd voicebox-pro
source venv/bin/activate
export CHATTERBOX_ENDPOINT="https://your-current-gradio-live-link"
python3 server.py
```

Open `http://127.0.0.1:8000`.

## Project layout

```
voicebox-pro/
├── server.py          # FastAPI backend
├── requirements.txt
├── jobs.json          # persisted job state — starts as {}
├── static/
│   ├── index.html
│   ├── app.js
│   └── styles.css
├── uploads/            # created automatically — reference clips & source docs land here
├── output/              # created automatically — generated wav files land here
└── venv/                # created by the command above — not shipped, not in the zip
```
