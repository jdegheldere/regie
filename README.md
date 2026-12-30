# Régie vidéo

App de planification et de publication de vidéos courtes, hébergée sur un VPS et accessible par Tailscale.

```
git clone https://github.com/jdegheldere/regie
sudo bash regie/vps/installer.sh
```

| Besoin | Commande |
|---|---|
| Mettre à jour | `git -C regie pull && sudo bash regie/vps/installer.sh` |
| Changer la clé GitHub | `sudo bash regie/vps/installer.sh --cle` |
| Changer le mot de passe | `sudo bash regie/vps/installer.sh --mdp` |
| Voir le journal | `sudo journalctl -u regie -f` |
| Tout retirer, copies des vidéos comprises | `sudo bash regie/vps/installer.sh --retirer` |

Réglages et secrets : `/var/lib/regie`, lisibles par le seul service. Vidéos et planning : dépôt privé.

[Confidentialité](CONFIDENTIALITE.md)
