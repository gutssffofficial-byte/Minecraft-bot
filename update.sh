#!/usr/bin/env bash
# Get the latest code from GitHub and restart the bot: sudo bash update.sh
{
  set -e
  cd "$(dirname "$(readlink -f "$0")")"
  git pull
  cp ./*.js ./ptero.sh /opt/atyro-bot/
  touch /opt/atyro-bot/limits.json
  chown atyro-bot /opt/atyro-bot/limits.json
  systemctl restart atyro-bot
  sleep 5
  systemctl is-active atyro-bot && echo "Update complete."
  exit
}
