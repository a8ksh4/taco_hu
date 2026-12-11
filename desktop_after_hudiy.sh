#!/bin/sh
# Start the desktop (taskbar + desktop icons/wallpaper) only once HUDIY has
# exited. HUDIY runs full screen, so while it is up they just sit in RAM
# (~50 MB on a 1 GB Pi), and the taskbar update checker pulls in packagekitd.
# Run from /etc/xdg/labwc/autostart in place of the stock pcmanfm/wf-panel lines.

start_desktop() {
    /usr/bin/lwrespawn /usr/bin/pcmanfm-pi &
    /usr/bin/lwrespawn /usr/bin/wf-panel-pi &
    exit 0
}

# Wait up to 2 minutes for HUDIY to come up; if it never does, give the desktop.
i=0
until pgrep -x hudiy >/dev/null; do
    i=$((i + 1))
    [ "$i" -ge 120 ] && start_desktop
    sleep 1
done

# HUDIY gone for 20 s straight (not just restarting): bring up the desktop.
gone=0
while pidof labwc >/dev/null; do
    if pgrep -x hudiy >/dev/null; then
        gone=0
    else
        gone=$((gone + 1))
        [ "$gone" -ge 20 ] && start_desktop
    fi
    sleep 1
done
