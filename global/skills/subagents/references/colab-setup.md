# Use a model on Colab as a Nexus Subagent

Start `llama-server` on a Colab L4 and add it to OpenCode on the Nexus host as an OpenAI-compatible provider. In Nexus, register a read-only user subagent named `muse-glimmer`. For details of Colab authentication and VM operation, see the `colab-operator` Skill if installed.

## Prerequisites

- The OpenCode v2 backend is enabled on the Nexus host. Operate from a shell on that host. The host-side examples use Python 3.9 or later.
- An authenticated official `google-colab-cli` and an OpenSSH key usable from the CLI. The SSH commands here use the `google-colab-cli` 0.8.1 form. Prepare it following the [official SSH steps](https://github.com/googlecolab/google-colab-cli/blob/v0.8.1/docs/06_ssh_access.md) as needed.
- A plan with Google Colab L4 and SSH, valid Compute Units, and permission to consume the VM. If resources are not allocated, check the state rather than changing settings on the spot. See [Colab usage terms and resource limits](https://research.google.com/colaboratory/faq.html#resource-limits).

## 1. Configure the provider on the host

Run once. It places a wrapper in the Nexus user settings and saves the original OpenCode executable to `native-command`. The API key is created locally the first time and passed to OpenCode through the child process environment. See [OpenCode custom providers](https://opencode.ai/docs/providers/#custom-provider).

```sh
export COLAB_SUBAGENT_DIR="$(nexusctl paths | python3 -c 'import json, sys; print(json.load(sys.stdin)["nexusContextHome"])')/user/config/colab-subagent"
umask 077
mkdir -p "$COLAB_SUBAGENT_DIR"

python3 - <<'PY'
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess

root = Path(os.environ["COLAB_SUBAGENT_DIR"])
native_config = root / "native-command"
if not native_config.exists():
    value = json.loads(subprocess.check_output(
        ["nexusctl", "config", "get", "backends.opencode.command"], text=True
    ))
    native = shutil.which(value or "opencode")
    if native is None or Path(native).resolve() == (root / "opencode-colab").resolve():
        raise SystemExit("Set the native OpenCode command before installing the Colab launcher")
    with native_config.open("x") as handle:
        handle.write(native + "\n")
key = root / "api-key"
if not key.exists():
    with key.open("x") as handle:
        handle.write(secrets.token_urlsafe(32) + "\n")
if key.stat().st_mode & 0o077:
    raise SystemExit("The API key must be readable only by the Nexus user")
PY

cat > "$COLAB_SUBAGENT_DIR/opencode-colab" <<'PY'
#!/usr/bin/env python3
import json
import os
from pathlib import Path
import sys

root = Path(__file__).resolve().parent
native = (root / "native-command").read_text().strip()
env = os.environ.copy()
key = root / "api-key"
if key.is_file() and not (key.stat().st_mode & 0o077):
    config = json.loads(env.get("OPENCODE_CONFIG_CONTENT") or "{}")
    config.setdefault("providers", {})["colab-spot"] = {
        "name": "Colab Spot",
        "package": "@opencode/ai/providers/openai-compatible",
        "env": ["NEXUS_GLIMMER_SPOT_API_KEY"],
        "settings": {"baseURL": "http://127.0.0.1:18765/v1"},
        "models": {"muse-glimmer-ja-en": {
            "name": "Muse Glimmer 1.5 (Colab L4)",
            "capabilities": {"tools": True},
            "limit": {"context": 8192, "output": 512},
        }},
    }
    env["NEXUS_GLIMMER_SPOT_API_KEY"] = key.read_text().strip()
    env["OPENCODE_CONFIG_CONTENT"] = json.dumps(config)
os.execve(native, [native, *sys.argv[1:]], env)
PY

chmod 700 "$COLAB_SUBAGENT_DIR/opencode-colab"
"$COLAB_SUBAGENT_DIR/opencode-colab" --standalone models | grep -Fx 'colab-spot/muse-glimmer-ja-en' &&
  nexusctl config set backends.opencode.command "$COLAB_SUBAGENT_DIR/opencode-colab"
```

Once the model ID shows with `--standalone models`, apply it with `nexusctl restart` after running work has settled. Threads and tasks in progress are waited for during restart. To return to the old command, use `nexusctl config set backends.opencode.command "$(cat "$COLAB_SUBAGENT_DIR/native-command")"` and apply it the same way.

## 2. Start the model on Colab

Fetch a pinned revision of the [public GGUF](https://huggingface.co/uep1up/Muse-Glimmer-1.5-30B-JA-EN-Abliterated-GGUF) and the [CUDA build of llama.cpp b13572](https://github.com/ggml-org/llama.cpp/releases/tag/b13572) onto the Colab VM. The GGUF is about 16.9 GB. If there is a reusable dedicated VM, use that session.

```sh
colab --config "$COLAB_SUBAGENT_DIR/sessions.json" sessions
# Create only once, when no dedicated session is running.
colab --config "$COLAB_SUBAGENT_DIR/sessions.json" new -s nexus-colab-spot --gpu L4
```

Run the next block in Bash. The key sent over SSH standard input is saved to an access-restricted file on the VM. The HTTP ports on both ends bind only to loopback.

```bash
set -o pipefail
{
  cat "$COLAB_SUBAGENT_DIR/api-key"
  cat <<'REMOTE'
set -euo pipefail
umask 077
[[ $(nvidia-smi --query-gpu=name --format=csv,noheader) == 'NVIDIA L4' ]]
if curl -fs --max-time 2 http://127.0.0.1:18080/health >/dev/null; then
  printf '%s\n' 'A model server is already running in this session.'
  exit 0
fi
root=$(mktemp -d /content/nexus-colab-spot-XXXXXX)
cd "$root"
printf '%s\n' "$COLAB_SPOT_KEY" > api-key
unset COLAB_SPOT_KEY

fetch() {
  curl --fail --silent --show-error --location --connect-timeout 20 --retry 2 --max-time 900 --output "$2" "$1"
  printf '%s  %s\n' "$3" "$2" | sha256sum -c -
}

release=https://github.com/ggml-org/llama.cpp/releases/download/b13572
llama=llama-b13572-bin-ubuntu-cuda-12.8-x64.tar.gz
cudart=cudart-llama-b13572-bin-ubuntu-cuda-12.8-x64.tar.gz
fetch "$release/$llama" "$llama" 76861a3fef7f479f2a067a332fd3380bba9f1c63798625d40959ff0e63787f62
fetch "$release/$cudart" "$cudart" 990fdffe7d78b71a452a676b82524217ab856c5b9714ba71a53b31d7eaa05ba3
python3 - "$llama" "$cudart" <<'PY'
import sys
import tarfile
for archive in sys.argv[1:]:
    with tarfile.open(archive) as package:
        package.extractall(filter="data")
PY
model=Muse-Glimmer-1.5-30B-JA-EN-Abliterated-Q4_K_M.gguf
repo=https://huggingface.co/uep1up/Muse-Glimmer-1.5-30B-JA-EN-Abliterated-GGUF
fetch "$repo/resolve/fe01a799137ee69d1a545ee179b7c7420c2e48af/$model" "$model" facd00620a7bdcedcb5ba806af38d8cb1b0a937888f404eda0f4c40270f12164

server=$(find "$root" -type f -name llama-server -print -quit)
lib_dirs=$(find "$root" -name '*.so*' -printf '%h\n' | sort -u | paste -sd: -)
export LD_LIBRARY_PATH="$lib_dirs${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
nohup "$server" -m "$model" -ngl 99 -c 8192 -np 1 -fa on --jinja --reasoning-effort low \
  --host 127.0.0.1 --port 18080 --alias muse-glimmer-ja-en --api-key-file "$root/api-key" \
  </dev/null > "$root/llama-server.log" 2>&1 &
pid=$!
for _ in $(seq 1 210); do
  if curl -fs --max-time 2 http://127.0.0.1:18080/health >/dev/null; then
    printf '%s\n' 'Colab model is ready.'
    exit 0
  fi
  kill -0 "$pid" 2>/dev/null || break
  sleep 2
done
kill "$pid" 2>/dev/null || true
tail -30 "$root/llama-server.log" >&2
exit 1
REMOTE
} | colab --config "$COLAB_SUBAGENT_DIR/sessions.json" ssh -s nexus-colab-spot -- \
  'IFS= read -r COLAB_SPOT_KEY && export COLAB_SPOT_KEY && exec bash -s'
```

If the same GGUF is already saved in Drive, open the same VM in a browser with `colab --config "$COLAB_SUBAGENT_DIR/sessions.json" url -s nexus-colab-spot`, run `from google.colab import drive` and `drive.mount('/content/drive')`, and approve. Then skip the model download lines above and set `model` to the absolute path under the mount to load that file directly.

## 3. Connect to the Nexus host loopback

HTTP is relayed through an SSH remote command. Run the following in a free terminal and leave it until you finish using the subagent. Because Colab may limit SSH to one connection, this relay serializes connections.

```bash
python3 - <<'PY'
import os
from pathlib import Path
import signal
import socketserver
import subprocess
import textwrap
import threading
import time

config = Path(os.environ["COLAB_SUBAGENT_DIR"]) / "sessions.json"
relay = textwrap.dedent('''
    import os
    import socket
    import sys
    import threading

    with socket.create_connection(("127.0.0.1", 18080), timeout=5) as upstream:
        upstream.settimeout(180)

        def upload():
            try:
                while data := os.read(0, 65536):
                    upstream.sendall(data)
                upstream.shutdown(socket.SHUT_WR)
            except OSError:
                pass

        threading.Thread(target=upload, daemon=True).start()
        try:
            while data := upstream.recv(65536):
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()
        except (TimeoutError, BrokenPipeError):
            pass
''')
command = ["colab", "--config", str(config), "ssh", "-s", "nexus-colab-spot", "--", "python3", "-u", "-c", relay]
slot = threading.Lock()

class Bridge(socketserver.BaseRequestHandler):
    def handle(self):
        with slot:
            for attempt in range(4):
                with subprocess.Popen(command, stdin=self.request, stdout=self.request,
                                      stderr=subprocess.PIPE, start_new_session=True) as ssh:
                    try:
                        _, error = ssh.communicate(timeout=190)
                    except subprocess.TimeoutExpired:
                        try:
                            os.killpg(ssh.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                        ssh.wait()
                        return
                if attempt < 3 and b"Already-active SSH session (HTTP 429)" in error:
                    time.sleep(0.5 * (attempt + 1))
                    continue
                if error:
                    os.write(2, error)
                return

with socketserver.ThreadingTCPServer(("127.0.0.1", 18765), Bridge) as server:
    server.daemon_threads = True
    print("Listening on http://127.0.0.1:18765/v1", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
PY
```

In another terminal, confirm `curl -fsS http://127.0.0.1:18765/health` responds. `availability` shows the state of model registration. Before use, also check that the inference server is running with `/health`.

## 4. Register in Nexus and check through the managed path

Register only if the user definition does not exist. If one with the same name exists, check its revision and settings and reuse it.

```sh
nexusctl subagents definition-save muse-glimmer --scope user --stdin <<'JSON'
{
  "expectedRevision": null,
  "metadata": {
    "description": "Read-only investigation and review with Muse Glimmer on Colab",
    "backend": "opencode",
    "model": "colab-spot/muse-glimmer-ja-en",
    "reasoningEffort": null,
    "sandbox": "read-only"
  },
  "instructions": "Handle the objective requested by the parent agent, verify the grounds with read and search tools, and return them."
}
JSON

nexusctl subagents definition muse-glimmer --scope user
nexus thread completions current --kind subagent --query muse-glimmer
nexus subagent dispatch current --agent muse-glimmer --scope user --prompt 'Check the startup steps in README'
```

Check the definition's `availability` and the Thread's candidates. If the model does not appear right after a restart, wait until OpenCode catalog loading has settled and read the list again. Use the returned Task ID and confirm the result with `nexus subagent receipt current <task-id>` and the Task output. The first time, ask for something you can verify, such as reading a file that exists in the target Thread.

## 5. Stop when finished

Confirm the worker has finished and stop the host-side relay with `Ctrl+C`. Stop the VM created by these steps even if startup failed.

```sh
colab --config "$COLAB_SUBAGENT_DIR/sessions.json" stop -s nexus-colab-spot
colab --config "$COLAB_SUBAGENT_DIR/sessions.json" sessions
```

Confirm the `nexus-colab-spot` assignment is gone. Other Colab sessions remain usable. To reuse it, restart the VM and relay and choose the registered `muse-glimmer` as an ordinary subagent.
