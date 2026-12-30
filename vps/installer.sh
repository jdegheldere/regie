#!/usr/bin/env bash
# Installe ou met à jour Régie vidéo sur un VPS Linux avec Tailscale.
#   sudo bash installer.sh            installe, ou met à jour en gardant les réglages
#   sudo bash installer.sh --cle      change la clé GitHub
#   sudo bash installer.sh --mdp      change le mot de passe
#   sudo bash installer.sh --retirer  enlève tout (tes vidéos restent sur GitHub)
set -euo pipefail
DEPOT="${DEPOT:-jdegheldere/regie-videos}"
PORT=8377; APP=/opt/regie; DATA=/var/lib/regie; UNIT=/etc/systemd/system/regie.service
dit() { printf '\n\033[1m%s\033[0m\n' "$*"; }
stop() { printf '\nArrêt : %s\n' "$*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || stop "lance ce script avec sudo."
ICI="$(cd "$(dirname "$0")" && pwd)"

port_serve() { cat "$DATA/port_https" 2>/dev/null || true; }
if [ "${1:-}" = --retirer ]; then
  p=$(port_serve); [ -z "$p" ] || tailscale serve --https="$p" off || true
  systemctl disable --now regie 2>/dev/null || true
  rm -rf "$UNIT" "$APP" "$DATA"; systemctl daemon-reload; userdel regie 2>/dev/null || true
  dit "Régie est retirée."; exit 0
fi

for c in git curl tar systemctl openssl; do command -v "$c" >/dev/null || stop "il manque « $c ». Installe-le (sudo apt install $c) puis relance."; done
command -v tailscale >/dev/null || stop "Tailscale est introuvable."
tailscale status >/dev/null 2>&1 || stop "Tailscale n'est pas connecté. Lance : sudo tailscale up"

dit "1/5  Fichiers"
id regie >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin regie
install -d -m 755 "$APP" "$APP/web"; install -d -o regie -g regie -m 700 "$DATA"
install -m 644 "$ICI/serveur.mjs" "$ICI/robot.mjs" "$APP/"; install -m 644 "$ICI"/web/* "$APP/web/"

dit "2/5  Node.js"
NODE=$(command -v node || true)
# un Node installé dans un dossier personnel serait illisible pour le service
case "$NODE" in /usr/*) ;; *) NODE="" ;; esac
if [ -n "$NODE" ] && [ "$("$NODE" -p 'process.versions.node.split(".")[0]')" -ge 20 ]; then echo "Node du système : $("$NODE" -v)"
else
  NODE=$APP/node/bin/node
  if [ ! -x "$NODE" ]; then
    case "$(uname -m)" in x86_64) A=x64 ;; aarch64) A=arm64 ;; *) stop "processeur non géré : $(uname -m)" ;; esac
    T=$(mktemp -d); trap 'rm -rf "$T"' EXIT; U=https://nodejs.org/dist/latest-v24.x
    curl -fsSL "$U/SHASUMS256.txt" -o "$T/sommes"
    F=$(awk -v s="linux-$A.tar.gz" 'index($2,s)==length($2)-length(s)+1{print $2}' "$T/sommes"); [ -n "$F" ] || stop "version de Node introuvable."
    curl -fsSL "$U/$F" -o "$T/$F"; (cd "$T" && grep " $F\$" sommes | sha256sum -c -) || stop "téléchargement de Node corrompu."
    mkdir -p "$APP/node"; tar xzf "$T/$F" -C "$APP/node" --strip-components=1 --no-same-owner
  fi
  echo "Node réservé à Régie : $("$NODE" -v)"
fi

dit "3/5  Réglages"
CLE=""; MDP=""
if [ ! -f "$DATA/serveur.json" ] || [ "${1:-}" = --cle ]; then
  echo "Clé GitHub limitée au dépôt $DEPOT, avec le droit Contents en écriture."
  echo "À créer ici : https://github.com/settings/personal-access-tokens/new"
  while :; do
    read -rsp "Colle la clé (rien ne s'affiche) : " CLE </dev/tty; echo
    R=$(curl -s -H @- "https://api.github.com/repos/$DEPOT" <<<"Authorization: Bearer $CLE" || true)
    if ! grep -q '"full_name"' <<<"$R"; then echo "Clé refusée, ou elle ne couvre pas $DEPOT. Recommence."; continue; fi
    if ! grep -q '"private": *true' <<<"$R"; then stop "$DEPOT est public. Passe-le en privé d'abord."; fi
    # créer un objet sans l'attacher à rien vérifie le droit d'écriture sans modifier le dépôt
    C=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H @- -d '{"content":"ok","encoding":"utf-8"}' "https://api.github.com/repos/$DEPOT/git/blobs" <<<"Authorization: Bearer $CLE" || true)
    [ "$C" = 201 ] && break
    echo "La clé lit le dépôt mais ne peut pas écrire (code $C). Donne-lui Contents en écriture."
  done
fi
if [ ! -f "$DATA/serveur.json" ] || [ "${1:-}" = --mdp ]; then
  while :; do
    read -rsp "Choisis un mot de passe pour l'app (10 caractères min) : " MDP </dev/tty; echo
    [ "${#MDP}" -ge 10 ] || { echo "Trop court."; continue; }
    read -rsp "Encore une fois : " MDP2 </dev/tty; echo
    [ "$MDP" = "$MDP2" ] && break; echo "Les deux sont différents."
  done
fi
CLE="$CLE" MDP="$MDP" DEPOT="$DEPOT" F="$DATA/serveur.json" "$NODE" -e '
const fs=require("fs"),c=require("crypto"),e=process.env,o=fs.existsSync(e.F)?JSON.parse(fs.readFileSync(e.F,"utf8")):{secrets:{}};
const h=n=>c.randomBytes(n).toString("hex");
o.depot??=e.DEPOT;o.cle_session??=h(32);o.ntfy??="https://ntfy.sh/regie-"+h(12);o.secrets.STORE_KEY??=h(32);
if(e.CLE)o.jeton=e.CLE.trim();
if(e.MDP){o.sel=h(16);o.mdp=c.scryptSync(e.MDP,o.sel,32).toString("hex");o.cle_session=h(32)}
fs.writeFileSync(e.F,JSON.stringify(o,null,2),{mode:0o600})'
chown regie:regie "$DATA/serveur.json"; chmod 600 "$DATA/serveur.json"; echo "Réglages enregistrés."

dit "4/5  Service"
cat > "$UNIT" <<FIN
[Unit]
Description=Régie vidéo
After=network-online.target
Wants=network-online.target

[Service]
User=regie
ExecStart=$NODE $APP/serveur.mjs
Environment=PORT=$PORT REGIE_DATA=$DATA
Restart=always
RestartSec=5
# laisse finir une publication en cours avant de s'arrêter
KillMode=mixed
TimeoutStopSec=600
MemoryMax=1500M
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
ReadWritePaths=$DATA

[Install]
WantedBy=multi-user.target
FIN
systemctl daemon-reload; systemctl enable -q regie; systemctl restart regie
for _ in $(seq 20); do curl -fs -o /dev/null "http://127.0.0.1:$PORT/" && break; sleep .5; done
curl -fs -o /dev/null "http://127.0.0.1:$PORT/" || { journalctl -u regie -n 20 --no-pager; stop "le service ne démarre pas (journal ci-dessus)."; }
echo "Le service tourne."

dit "5/5  Accès par Tailscale"
P=$(port_serve)
if [ -z "$P" ]; then # ne pas écraser un autre service déjà partagé
  S=$(tailscale serve status --json 2>/dev/null || echo '{}')
  for P in 443 8443 10000 8444; do grep -q "\"$P\"\|:$P\"" <<<"$S" || break; done
fi
echo "Si un lien s'affiche, ouvre-le pour activer HTTPS sur ton réseau Tailscale."
tailscale serve --bg --https="$P" "http://127.0.0.1:$PORT" || stop "Tailscale a refusé. Active MagicDNS et HTTPS sur https://login.tailscale.com/admin/dns puis relance."
echo "$P" > "$DATA/port_https"
N=$(tailscale status --json | "$NODE" -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).Self.DNSName.replace(/\.$/,"")')
dit "C'est prêt : https://$N$([ "$P" = 443 ] || echo ":$P")/"
echo "Ouvre cette adresse sur ton téléphone, avec Tailscale actif."
echo "Journal : sudo journalctl -u regie -f"
