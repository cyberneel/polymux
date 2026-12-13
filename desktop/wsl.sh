#!/bin/bash
# Runs inside the distribution, started by the Windows app from the folder this file is in.
#   wsl.sh        unpack the Linux build the first time, then become the server
#   wsl.sh tmux   install tmux (the app runs this one as root, when asked to)
set -eu
if [ "${1:-}" = tmux ]; then
  export DEBIAN_FRONTEND=noninteractive
  if command -v apt-get >/dev/null; then apt-get update -q && apt-get install -y -q tmux
  elif command -v dnf >/dev/null; then dnf install -y tmux
  elif command -v zypper >/dev/null; then zypper --non-interactive install tmux
  elif command -v pacman >/dev/null; then pacman -Sy --noconfirm tmux
  elif command -v apk >/dev/null; then apk add tmux
  else echo "No package manager found here that Polymux knows. Install tmux yourself, then try again."; exit 1; fi </dev/null
  exit
fi

# The PATH a terminal gets: nvm and friends add themselves in files only an interactive shell reads.
path=$("${SHELL:-/bin/bash}" -lic 'printf "\n%s" "$PATH"' 2>/dev/null </dev/null | tail -n 1) || true
[ -z "$path" ] || export PATH="$path"
# tmux turns every non-ASCII character into _ without a UTF-8 locale, and a fresh distribution may have none.
case "${LC_ALL:-${LANG:-}}" in *[Uu][Tt][Ff]*) ;; *) unset LC_ALL; export LANG=C.UTF-8 ;; esac
command -v tmux >/dev/null || { echo "tmux isn't installed in $WSL_DISTRO_NAME."; exit 42; }

all=${XDG_DATA_HOME:-$HOME/.local/share}/polymux-app
dir=$all/$(cksum < polymux-linux.tar.gz | tr ' ' -)
if [ ! -d "$dir" ]; then
  rm -rf "$all"; mkdir -p "$dir.new" # one build at a time
  tar -xzf polymux-linux.tar.gz -C "$dir.new"
  mv "$dir.new" "$dir"
fi
cd "$dir"
exec ./node server/src/server.js
