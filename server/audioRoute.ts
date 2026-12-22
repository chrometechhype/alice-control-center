import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StationAdapter } from './adapters/StationAdapter.ts';
import { connectionManager } from './connection.ts';
import { AccError } from './errors.ts';
import { eventLog } from './events.ts';
import { clearNowPlaying, setNowPlaying } from './nowPlaying.ts';

/**
 * The station's stock sound goes through the ALSA PCM named `default`. While headphones are routed
 * the panel turns that name into a small software mixer with three inputs:
 *
 *   default playback -> acc_voice FIFO   (Alice's voice, system sounds)
 *   acc_music        -> acc_music FIFO   (Yandex Music, retargeted in a temporary quasar.cfg)
 *   acc_clip         -> acc_clip FIFO    (clips played by the panel)
 *
 * A tiny Go daemon (`acc-mixer`, uploaded to /tmp) opens the three FIFOs, adds the samples and writes
 * one continuous S16_LE 48 kHz stereo stream to `acc_bt_out`, the single BlueALSA A2DP transport.
 * BlueALSA only allows one reader per transport and ALSA's own `dmix` cannot sit on top of it, so
 * mixing has to happen before the transport is opened. `default` capture stays byte-for-byte stock.
 *
 * The quasar overlay does two things and refuses to mount unless both worked:
 *   1. drops `"bluetooth_player"` from supportedFeatures, so platformd stops treating our own A2DP
 *      output as an external player and taking audio focus away from Yandex Music;
 *   2. changes audioclient.controller.playbackParams.common.deviceName from `default` to `acc_music`,
 *      so music has its own pipe and cannot interleave bytes with Alice's voice.
 *
 * Nothing is written to flash: the ALSA change lives in /tmp, the config change is a bind mount over
 * /system/vendor/quasar/quasar.cfg, and the mixer binary is uploaded to /tmp. A reboot restores stock.
 */
const SCRIPT_PATH = '/tmp/acc-audio-route.sh';
const ROUTE_MARK = '# ACC: Bluetooth headphones output';
const FALLBACK_VOLUME_CONF = '/etc/asound-softvol.conf';
const MIXER_REMOTE = '/tmp/acc-mixer';
const MIXER_SOURCES = ['voice', 'music', 'clip'] as const;

export const ROUTE_SCRIPT = String.raw`#!/bin/sh
MARK='# ACC: Bluetooth headphones output'
VOL=/tmp/asound-vol.conf
ETC=/etc/asound.conf
ACOPY=/tmp/acc-asound.conf
LINK=/tmp/acc-vol-link.txt
ORIG=/tmp/acc-vol-orig.conf
NEW=/tmp/acc-vol.new
FALLBACK=` + FALLBACK_VOLUME_CONF + String.raw`
CFG=/system/vendor/quasar/quasar.cfg
PCFG=/tmp/acc-quasar.cfg
MIXDIR=/tmp/acc-mix
MIXER=/tmp/acc-mixer
MIXPID=/tmp/acc-mix/mixer.pid
MIXSTAT=/tmp/acc-mix/status
MIXLOG=/tmp/acc-mixer.log

nap() {
  sleep 0.25 2>/dev/null || sleep 1
}

is_bound() {
  grep -q "$CFG" /proc/mounts 2>/dev/null
}

platformd_pid() {
  ps w 2>/dev/null | awk '/maind --platformd/ && !/awk/ {print $1; exit}'
}

mediad_pid() {
  ps w 2>/dev/null | awk '/maind --mediad/ && !/awk/ {print $1; exit}'
}

# Ask the daemon to stop first; only a process that ignored SIGTERM for five seconds is killed hard.
# maind is respawned by the station's supervisor, so the new pid is the proof that the restart worked.
restart_platformd() {
  old=$(platformd_pid)
  [ -n "$old" ] || { echo ACC_NO_PLATFORMD; return 1; }
  kill "$old" 2>/dev/null
  i=0
  while [ $i -lt 20 ]; do
    sleep 1
    new=$(platformd_pid)
    if [ -n "$new" ] && [ "$new" != "$old" ]; then
      echo "ACC_PLATFORMD $new"
      return 0
    fi
    i=$((i+1))
  done
  kill -9 "$old" 2>/dev/null
  i=0
  while [ $i -lt 25 ]; do
    sleep 1
    new=$(platformd_pid)
    if [ -n "$new" ] && [ "$new" != "$old" ]; then
      echo "ACC_PLATFORMD $new"
      return 0
    fi
    i=$((i+1))
  done
  echo ACC_PLATFORMD_TIMEOUT
  return 1
}

restart_mediad() {
  old=$(mediad_pid)
  [ -n "$old" ] || { echo ACC_NO_MEDIAD; return 1; }
  kill "$old" 2>/dev/null
  i=0
  while [ $i -lt 20 ]; do
    sleep 1
    new=$(mediad_pid)
    if [ -n "$new" ] && [ "$new" != "$old" ]; then
      echo "ACC_MEDIAD $new"
      return 0
    fi
    i=$((i+1))
  done
  kill -9 "$old" 2>/dev/null
  i=0
  while [ $i -lt 25 ]; do
    sleep 1
    new=$(mediad_pid)
    if [ -n "$new" ] && [ "$new" != "$old" ]; then
      echo "ACC_MEDIAD $new"
      return 0
    fi
    i=$((i+1))
  done
  echo ACC_MEDIAD_TIMEOUT
  return 1
}

# Which file can this firmware be steered through? Newer layouts keep the volume chain in /tmp,
# older ones have only the read-only /etc/asound.conf.
layout_of() {
  if [ -e "$VOL" ]; then
    echo tmp
  elif [ -f "$ETC" ]; then
    echo etc
  else
    echo none
  fi
}

# The file that is actually steering ALSA right now.
route_file() {
  if grep -q "$ETC" /proc/mounts 2>/dev/null && [ -f "$ACOPY" ]; then
    echo "$ACOPY"
  else
    echo "$VOL"
  fi
}

strip_mark() {
  awk -v m="$MARK" '$0 == m {exit} {print}' "$1"
}

# Saves the stock file once. If /tmp state was partially lost while a route was still installed, the
# stock part before our marker is recovered from the installed copy instead of being saved as original.
remember_original() {
  if [ "$1" = tmp ]; then
    [ -s "$ORIG" ] && return 0
    if [ -L "$VOL" ]; then
      readlink "$VOL" > "$LINK" 2>/dev/null
      cat "$VOL" > "$ORIG" 2>/dev/null
    elif [ -f "$VOL" ] && grep -q "$MARK" "$VOL" 2>/dev/null; then
      strip_mark "$VOL" > "$ORIG" 2>/dev/null
    elif [ -f "$VOL" ]; then
      cat "$VOL" > "$ORIG" 2>/dev/null
    elif [ -f "$FALLBACK" ]; then
      cp "$FALLBACK" "$ORIG" 2>/dev/null
    fi
    [ -s "$ORIG" ] || { cp "$FALLBACK" "$ORIG" 2>/dev/null; }
    [ -s "$ORIG" ]
  else
    [ -s "$ORIG" ] && return 0
    if [ -f "$ACOPY" ] && grep -q "$MARK" "$ACOPY" 2>/dev/null; then
      strip_mark "$ACOPY" > "$ORIG" 2>/dev/null
    elif grep -q "$ETC" /proc/mounts 2>/dev/null && [ -f "$ACOPY" ]; then
      strip_mark "$ACOPY" > "$ORIG" 2>/dev/null
    elif [ -f "$ETC" ]; then
      cat "$ETC" > "$ORIG" 2>/dev/null
    fi
    [ -s "$ORIG" ]
  fi
}

# Two definitions of one node leave it to luck which one ALSA keeps, so the stock pcm.!default is
# taken out before ours is appended. Its braces are counted, not guessed, because the block spans
# several lines and the file also defines other pcm nodes with the same shape.
strip_default() {
  awk '
    inblock == 0 && /^pcm\.!default[ \t]*\{/ { inblock = 1; depth = 0 }
    inblock {
      o = gsub(/\{/, "{"); c = gsub(/\}/, "}"); depth += o - c
      if (depth <= 0) inblock = 0
      next
    }
    { print }
  ' "$1"
}

# The microphone has to survive the switch: whatever the stock default records from is what we keep.
capture_of() {
  awk '
    /^pcm\.!default[ \t]*\{/ { inblock = 1; depth = 0 }
    inblock {
      o = gsub(/\{/, "{"); c = gsub(/\}/, "}"); depth += o - c
      if (match($0, /capture\.pcm[ \t]*"[^"]*"/)) {
        s = substr($0, RSTART, RLENGTH)
        sub(/^[^"]*"/, "", s); sub(/"$/, "", s)
        print s; exit
      }
      if (depth <= 0) inblock = 0
    }
  ' "$1"
}

# Alice moves a single ALSA control. Its name is part of the firmware, not of the panel, so it is
# read from the original config.
volume_control_of() {
  awk '
    match($0, /name[ \t]*"[^"]*Playback Volume"/) {
      s = substr($0, RSTART, RLENGTH)
      sub(/^[^"]*"/, "", s); sub(/".*$/, "", s)
      print s; exit
    }
  ' "$1"
}

emit_fifo_pcm() {
  echo "pcm.acc_$1 {"
  echo "  type plug"
  echo "  slave {"
  echo "    pcm {"
  echo "      type file"
  echo "      slave.pcm \"null\""
  echo "      file \"/tmp/acc-mix/$1.fifo\""
  echo "      format \"raw\""
  echo "      perm 0666"
  echo "      truncate true"
  echo "    }"
  echo "    format S16_LE"
  echo "    channels 2"
  echo "    rate 48000"
  echo "  }"
  echo "}"
}

emit_chain() {
  strip_default "$1"
  echo ""
  echo "$MARK"
  echo "pcm.acc_bt_raw {"
  echo "  type plug"
  echo "  slave.pcm {"
  echo "    type bluealsa"
  echo "    device \"$2\""
  echo "    profile \"a2dp\""
  echo "  }"
  echo "}"
  echo "pcm.acc_bt_out {"
  echo "  type softvol"
  echo "  min_dB -60.0"
  echo "  slave.pcm \"acc_bt_raw\""
  echo "  control {"
  echo "    name \"$4\""
  echo "    card 0"
  echo "  }"
  echo "}"
  emit_fifo_pcm voice
  emit_fifo_pcm music
  emit_fifo_pcm clip
  echo "pcm.!default {"
  echo "  type asym"
  echo "  playback.pcm \"acc_voice\""
  echo "  capture.pcm \"$3\""
  echo "}"
}

# Rewrites only audioclient.controller.playbackParams.common.deviceName -> "acc_music".
# The config is pretty-printed JSON and the gstPipeline strings contain braces, so this tracks block
# indentation and the audioclient -> controller -> playbackParams -> common path instead of counting
# braces. Exits 1 when the path or the deviceName line was not found, so an unfamiliar firmware fails
# the route instead of silently leaving music on the voice FIFO.
overlay_awk() {
  awk '
    function indent(s) { match(s, /^[ \t]*/); return RLENGTH }
    BEGIN { a=-1; c=-1; pb=-1; cm=-1; ok=0; done=0 }
    {
      line=$0
      li=indent(line)
      if (a >= 0 && li <= a && line ~ /^[ \t]*\}/) { a=-1; c=-1; pb=-1; cm=-1 }
      if (!done && a < 0 && line ~ /^[ \t]*"audioclient"[ \t]*:[ \t]*\{/) {
        a=li
      } else if (a >= 0) {
        if (cm >= 0 && li <= cm && line ~ /^[ \t]*\}/) { cm=-1 }
        if (pb >= 0 && li <= pb && line ~ /^[ \t]*\}/) { pb=-1; cm=-1 }
        if (c >= 0 && li <= c && line ~ /^[ \t]*\}/) { c=-1; pb=-1; cm=-1 }
        if (c < 0 && line ~ /^[ \t]*"controller"[ \t]*:[ \t]*\{/) {
          c=li
        } else if (c >= 0 && pb < 0 && line ~ /^[ \t]*"playbackParams"[ \t]*:[ \t]*\{/) {
          pb=li
        } else if (pb >= 0) {
          if (cm < 0 && line ~ /^[ \t]*"common"[ \t]*:[ \t]*\{/) {
            cm=li
          } else if (cm >= 0 && !done && line ~ /^[ \t]*"deviceName"[ \t]*:[ \t]*"(default|acc_music)"/) {
            if (line ~ /"default"/) sub(/"default"/, "\"acc_music\"", line)
            ok=1; done=1
          }
        }
      }
      print line
    }
    END { if (!ok) exit 1 }
  ' "$1"
}

overlay_valid() {
  [ -r "$CFG" ] || return 1
  grep -q '"deviceName"[ \t]*:[ \t]*"acc_music"' "$CFG" 2>/dev/null || return 1
  if grep -q '"bluetooth_player"' "$CFG" 2>/dev/null; then return 1; fi
  return 0
}

overlay_report() {
  if is_bound; then
    if overlay_valid; then
      echo ACC_OVERLAY on
    else
      echo ACC_OVERLAY bad
    fi
  else
    echo ACC_OVERLAY off
  fi
}

overlay_cleanup_tmp() {
  rm -f "$PCFG.new" "$PCFG.base" "$PCFG.tmp"
}

overlay_enable() {
  if is_bound; then
    if overlay_valid; then
      echo ACC_OVERLAY_UNCHANGED
      return 0
    fi
    umount "$CFG" 2>/dev/null || umount -l "$CFG" 2>/dev/null
    if is_bound; then
      echo ACC_OVERLAY_UMOUNT_FAILED
      return 1
    fi
    rm -f "$PCFG"
  fi
  if [ ! -r "$CFG" ]; then
    echo ACC_OVERLAY_UNSUPPORTED
    return 1
  fi
  rm -f "$PCFG" "$PCFG.new" "$PCFG.base" "$PCFG.tmp"
  cp "$CFG" "$PCFG.base" 2>/dev/null || { overlay_cleanup_tmp; echo ACC_OVERLAY_COPY_FAILED; return 1; }
  if ! overlay_awk "$PCFG.base" > "$PCFG.tmp" 2>/dev/null; then
    overlay_cleanup_tmp
    echo ACC_OVERLAY_UNSUPPORTED
    return 1
  fi
  awk '!/^[ \t]*"bluetooth_player"[ \t]*,?[ \t]*$/' "$PCFG.tmp" > "$PCFG.new" 2>/dev/null || {
    overlay_cleanup_tmp
    echo ACC_OVERLAY_COPY_FAILED
    return 1
  }
  if grep -q '"bluetooth_player"' "$PCFG.new" 2>/dev/null; then
    overlay_cleanup_tmp
    echo ACC_OVERLAY_UNSUPPORTED
    return 1
  fi
  if ! grep -q '"deviceName"[ \t]*:[ \t]*"acc_music"' "$PCFG.new" 2>/dev/null; then
    overlay_cleanup_tmp
    echo ACC_OVERLAY_UNSUPPORTED
    return 1
  fi
  mv -f "$PCFG.new" "$PCFG" 2>/dev/null || { overlay_cleanup_tmp; echo ACC_OVERLAY_COPY_FAILED; return 1; }
  overlay_cleanup_tmp
  mount --bind "$PCFG" "$CFG" 2>/dev/null || { rm -f "$PCFG"; echo ACC_OVERLAY_MOUNT_FAILED; return 1; }
  if ! is_bound || ! overlay_valid; then
    umount "$CFG" 2>/dev/null || umount -l "$CFG" 2>/dev/null
    rm -f "$PCFG"
    echo ACC_OVERLAY_MOUNT_FAILED
    return 1
  fi
  echo ACC_OVERLAY_ON
  return 0
}

overlay_disable() {
  if ! is_bound; then
    rm -f "$PCFG" "$PCFG.new" "$PCFG.base" "$PCFG.tmp"
    echo ACC_OVERLAY_OFF
    return 0
  fi
  umount "$CFG" 2>/dev/null || umount -l "$CFG" 2>/dev/null
  if is_bound; then
    echo ACC_OVERLAY_UMOUNT_FAILED
    return 1
  fi
  rm -f "$PCFG" "$PCFG.new" "$PCFG.base" "$PCFG.tmp"
  echo ACC_OVERLAY_OFF
  return 0
}

mixer_pid() {
  pid=$(head -n 1 "$MIXPID" 2>/dev/null)
  case "$pid" in
    ''|*[!0-9]*) pid= ;;
  esac
  if [ -n "$pid" ] && [ -r "/proc/$pid/cmdline" ]; then
    if tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q "/tmp/acc-mixer"; then
      echo "$pid"
      return 0
    fi
  fi
  ps w 2>/dev/null | awk 'index($0, "/tmp/acc-mixer") > 0 && !/awk/ {print $1; exit}'
}

stop_mixer() {
  pid=$(mixer_pid)
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null
    i=0
    while [ $i -lt 15 ]; do
      kill -0 "$pid" 2>/dev/null || break
      nap
      i=$((i+1))
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -9 "$pid" 2>/dev/null
    fi
  fi
  rm -f "$MIXPID"
  return 0
}

mixer_health() {
  pid=$(mixer_pid)
  if [ -z "$pid" ]; then
    echo dead
    return 1
  fi
  out=$(sed -n 's/^out=//p' "$MIXSTAT" 2>/dev/null | head -n 1)
  spid=$(sed -n 's/^pid=//p' "$MIXSTAT" 2>/dev/null | head -n 1)
  upd=$(sed -n 's/^updated=//p' "$MIXSTAT" 2>/dev/null | head -n 1)
  case "$upd" in
    ''|*[!0-9]*) echo stale; return 1 ;;
  esac
  now=$(date +%s 2>/dev/null || echo 0)
  age=$((now - upd))
  [ "$age" -lt 0 ] && age=0
  if [ "$spid" != "$pid" ] || [ "$age" -gt 8 ]; then
    echo stale
    return 1
  fi
  case "$out" in
    ok) echo ok; return 0 ;;
    retry) echo retry; return 1 ;;
    starting) echo starting; return 1 ;;
    *) echo dead; return 1 ;;
  esac
}

# Starts a fresh mixer and waits until aplay has opened the BlueALSA transport and stayed alive.
# Existing FIFOs are kept by the mixer itself, so a client already blocked in open(2) stays attached
# to the same inode across a restart.
start_mixer() {
  if [ ! -x "$MIXER" ]; then
    echo ACC_NO_MIXER
    return 1
  fi
  mkdir -p "$MIXDIR" 2>/dev/null || { echo ACC_MIXER_MKDIR_FAILED; return 1; }
  rm -f "$MIXSTAT" "$MIXDIR/status.tmp"
  ( "$MIXER" -dir "$MIXDIR" -out acc_bt_out >> "$MIXLOG" 2>&1 </dev/null & echo $! > "$MIXPID" )
  i=0
  while [ $i -lt 40 ]; do
    nap
    pid=$(mixer_pid)
    if [ -n "$pid" ]; then
      st=$(mixer_health 2>/dev/null)
      if [ "$st" = ok ]; then
        echo "ACC_MIXER_STARTED $pid"
        return 0
      fi
    fi
    i=$((i+1))
  done
  st=$(mixer_health 2>/dev/null)
  [ -n "$st" ] || st=dead
  stop_mixer
  echo "ACC_MIXER_FAILED $st"
  return 1
}

install_chain() {
  if [ "$1" = etc ]; then
    if grep -q "$ETC" /proc/mounts 2>/dev/null && [ -f "$ACOPY" ]; then
      # The copy is already mounted where ALSA reads it, so the new text goes into that very inode:
      # replacing it by mv would leave the mount pointing at the old sound.
      cat "$NEW" > "$ACOPY" 2>/dev/null || return 1
      rm -f "$NEW"
    else
      cp "$NEW" "$ACOPY" 2>/dev/null || { rm -f "$NEW"; return 1; }
      rm -f "$NEW"
      mount --bind "$ACOPY" "$ETC" 2>/dev/null || { rm -f "$ACOPY"; return 1; }
      grep -q "$ETC" /proc/mounts 2>/dev/null || { rm -f "$ACOPY"; return 1; }
    fi
  else
    mv -f "$NEW" "$VOL" 2>/dev/null || { rm -f "$NEW"; return 1; }
  fi
  return 0
}

restore_alsa() {
  if grep -q "$ETC" /proc/mounts 2>/dev/null; then
    umount "$ETC" 2>/dev/null || umount -l "$ETC" 2>/dev/null
    if grep -q "$ETC" /proc/mounts 2>/dev/null; then
      echo ACC_RESTORE_FAILED
      return 1
    fi
    rm -f "$ACOPY"
  elif [ -f "$ACOPY" ]; then
    rm -f "$ACOPY"
  fi
  if grep -q "$MARK" "$VOL" 2>/dev/null; then
    link=$(cat "$LINK" 2>/dev/null)
    rm -f "$VOL"
    if [ -n "$link" ]; then
      ln -s "$link" "$VOL" 2>/dev/null || { echo ACC_RESTORE_FAILED; return 1; }
    elif [ -s "$ORIG" ]; then
      cp "$ORIG" "$VOL" 2>/dev/null || { echo ACC_RESTORE_FAILED; return 1; }
    elif [ -f "$FALLBACK" ]; then
      ln -s "$FALLBACK" "$VOL" 2>/dev/null || { echo ACC_RESTORE_FAILED; return 1; }
    else
      echo ACC_RESTORE_FAILED
      return 1
    fi
  fi
  rm -f "$LINK" "$ORIG" "$NEW"
  echo ACC_ROUTE_OFF
  return 0
}

rollback_enable() {
  stop_mixer >/dev/null 2>&1
  ov_was=0
  if is_bound; then
    ov_was=1
    overlay_disable >/dev/null 2>&1
  else
    overlay_disable >/dev/null 2>&1
  fi
  restore_alsa >/dev/null 2>&1
  if [ "$ov_was" = 1 ]; then
    restart_platformd >/dev/null 2>&1
  fi
  restart_mediad >/dev/null 2>&1
  rm -rf "$MIXDIR" 2>/dev/null
  echo ACC_ROLLED_BACK
}

# The headphones keep their own gain (AVRCP absolute volume), and a freshly paired device usually gets
# a low one. Put it at 0 dB once, so the station's Master control, which Alice and the panel move,
# becomes the only volume the listener has to think about.
set_bt_max() {
  nid=$(amixer -D bluealsa controls 2>/dev/null | grep "A2DP Playback Volume" | grep -o "numid=[0-9]*" | head -n 1 | cut -d= -f2)
  [ -n "$nid" ] || { echo ACC_BT_VOL_SKIPPED; return 0; }
  if amixer -D bluealsa cset numid="$nid" 100% >/dev/null 2>&1; then
    echo "ACC_BT_VOL $nid"
  else
    echo ACC_BT_VOL_FAILED
  fi
}

case "$1" in
  enable)
    ADDR=$2
    case "$ADDR" in
      [0-9A-F][0-9A-F]:[0-9A-F][0-9A-F]:[0-9A-F][0-9A-F]:[0-9A-F][0-9A-F]:[0-9A-F][0-9A-F]:[0-9A-F][0-9A-F]) ;;
      *) echo ACC_BAD_ADDRESS; exit 2 ;;
    esac
    if ! bluetoothctl info "$ADDR" 2>/dev/null | grep -q "Audio Sink"; then
      echo ACC_NOT_AUDIO
      exit 0
    fi
    ready=0
    i=0
    while [ $i -lt 20 ]; do
      if bluealsa-aplay -L 2>/dev/null | grep -q "DEV=$ADDR,PROFILE=a2dp"; then
        ready=1
        break
      fi
      i=$((i+1))
      sleep 1
    done
    if [ "$ready" != 1 ]; then
      echo ACC_NO_A2DP
      exit 6
    fi
    lay=$(layout_of)
    if [ "$lay" = none ]; then
      echo ACC_NO_LAYOUT
      ls -l "$VOL" "$ETC" "$FALLBACK" 2>&1 | sed 's/^/ACC_LS /'
      exit 3
    fi
    remember_original "$lay" || { echo ACC_NO_ORIGINAL; exit 3; }
    [ -s "$ORIG" ] || { echo ACC_NO_ORIGINAL; exit 3; }
    target=$VOL
    [ "$lay" = etc ] && target=$ACOPY
    cap=$(capture_of "$ORIG")
    [ -n "$cap" ] || cap=multi_capture
    ctl=$(volume_control_of "$ORIG")
    [ -n "$ctl" ] || ctl='Master Playback Volume'

    stop_mixer
    { emit_chain "$ORIG" "$ADDR" "$cap" "$ctl"; } > "$NEW" 2>/dev/null || { rm -f "$NEW"; echo ACC_WRITE_FAILED; exit 4; }
    if ! install_chain "$lay"; then
      rm -f "$NEW"
      echo ACC_WRITE_FAILED
      exit 4
    fi
    if [ "$lay" = etc ]; then
      echo ACC_MOUNT_ON
    fi

    ov=$(overlay_enable)
    ov_rc=$?
    echo "$ov"
    if [ "$ov_rc" -ne 0 ]; then
      echo ACC_ROUTE_FAILED
      rollback_enable
      exit 8
    fi

    # platformd must already run without the bluetooth_player feature before the mixer opens the
    # A2DP transport: otherwise the old process sees our own stream as an external player for the
    # few seconds the mixer is starting and takes audio focus away from Yandex Music.
    if [ "$ov" = "ACC_OVERLAY_ON" ]; then
      if ! restart_platformd; then
        echo ACC_ROUTE_FAILED
        rollback_enable
        exit 9
      fi
    fi

    if ! start_mixer; then
      echo ACC_ROUTE_FAILED
      rollback_enable
      exit 7
    fi

    if ! restart_mediad; then
      echo ACC_ROUTE_FAILED
      rollback_enable
      exit 5
    fi

    set_bt_max
    echo ACC_ROUTE_ON
    ;;
  disable)
    changed=0
    stop_mixer
    if is_bound; then
      changed=1
      if ! overlay_disable; then
        echo ACC_RESTORE_FAILED
        exit 5
      fi
    else
      overlay_disable >/dev/null 2>&1
    fi
    if grep -q "$MARK" "$VOL" 2>/dev/null || grep -q "$ETC" /proc/mounts 2>/dev/null || [ -f "$ACOPY" ]; then
      changed=1
      if ! restore_alsa; then
        echo ACC_RESTORE_FAILED
        exit 5
      fi
    else
      echo ACC_ROUTE_OFF
    fi
    daemon_failed=0
    if [ "$changed" = 1 ]; then
      # Both daemons may still have a playback process blocked on one of the removed FIFOs; a
      # restart is the only way to unstick them after the speaker chain is back.
      if ! restart_platformd >/dev/null 2>&1; then
        daemon_failed=1
      fi
      if ! restart_mediad; then
        daemon_failed=1
      fi
    fi
    if [ "$daemon_failed" = 0 ]; then
      rm -rf "$MIXDIR" 2>/dev/null
    fi
    ;;
  restart-mixer)
    target=$(route_file)
    if ! grep -q "$MARK" "$target" 2>/dev/null; then
      echo ACC_NO_ROUTE
      exit 0
    fi
    stop_mixer
    if ! start_mixer; then
      echo ACC_MIXER_RESTART_FAILED
      exit 7
    fi
    ;;
  state)
    target=$(route_file)
    on=0
    if grep -q "$MARK" "$target" 2>/dev/null; then
      on=1
      addr=$(sed -n 's/.*device "\(..:..:..:..:..:..\)".*/\1/p' "$target" | head -n 1)
      echo "ACC_STATE on $addr"
      if grep -q "pcm.acc_voice" "$target" 2>/dev/null && grep -q "pcm.acc_music" "$target" 2>/dev/null && grep -q "pcm.acc_clip" "$target" 2>/dev/null; then
        echo ACC_CHAIN ok
      else
        echo ACC_CHAIN incomplete
      fi
      echo "ACC_MIXER $(mixer_health 2>/dev/null || true)"
    else
      echo ACC_STATE off
      echo "ACC_MIXER $(mixer_health 2>/dev/null || true)"
    fi
    overlay_report
    ;;
  render)
    # Test seam: print the chain that would be installed for the config given as $2.
    addr=AA:BB:CC:DD:EE:FF
    [ -n "$3" ] && addr=$3
    cap=$(capture_of "$2")
    [ -n "$cap" ] || cap=multi_capture
    ctl=$(volume_control_of "$2")
    [ -n "$ctl" ] || ctl='Master Playback Volume'
    emit_chain "$2" "$addr" "$cap" "$ctl"
    ;;
  overlay-render)
    # Test seam: print the modified quasar config without writing or mounting anything.
    [ -r "$2" ] || exit 2
    tmp="/tmp/acc-overlay-render.$$"
    overlay_awk "$2" > "$tmp" || { rm -f "$tmp"; exit 1; }
    awk '!/^[ \t]*"bluetooth_player"[ \t]*,?[ \t]*$/' "$tmp"
    rm -f "$tmp"
    ;;
esac
`;

/** Whether the config override is active; kept for API compatibility, now always 'on' on a route. */
export type MusicMode = 'on' | 'off' | 'unsupported';
export type MixerHealth = 'ok' | 'retry' | 'dead' | 'stale' | 'starting' | 'none';
export type OverlayHealth = 'on' | 'off' | 'bad';

export interface AudioRouteState {
  on: boolean;
  address: string | null;
  music: MusicMode;
  overlay: OverlayHealth;
  mixer: MixerHealth;
  chain: 'ok' | 'incomplete';
}

export interface AudioRouteResult {
  on: boolean;
  address: string | null;
  restarted: boolean;
  skipped?: boolean;
  music?: MusicMode;
  mixer?: MixerHealth;
  error?: string;
}

interface CachedRoute {
  address: string | null;
  overlay: OverlayHealth;
  mixer: MixerHealth;
  chain: 'ok' | 'incomplete';
  at: number;
}

let cached: CachedRoute | null = null;
let misses = 0;
let mixerMisses = 0;
let fireAttemptAt = 0;

/**
 * Every operation that rewrites ALSA, the quasar overlay or the mixer daemon runs one at a time.
 * The user pressing a button while the watchdog is auto-routing must not execute two `enable`s
 * (or an `enable` and a `disable`) against the same /tmp state concurrently.
 */
let routeLock: Promise<void> = Promise.resolve();
let activeRouteJobs = 0;

function exclusiveRoute<T>(task: () => Promise<T>): Promise<T> {
  activeRouteJobs += 1;
  const previous = routeLock;
  let release!: () => void;
  routeLock = new Promise<void>((resolve) => {
    release = resolve;
  });
  return (async () => {
    try {
      await previous.catch(() => undefined);
      return await task();
    } finally {
      activeRouteJobs -= 1;
      release();
    }
  })();
}

/** Devices for which the user explicitly chose the speaker; auto-route must not undo that choice. */
const speakerPreferred = new Set<string>();

function stateFromCache(entry: CachedRoute): AudioRouteState {
  const on = Boolean(entry.address);
  return {
    on,
    address: entry.address,
    music: on && entry.overlay === 'on' ? 'on' : 'off',
    overlay: entry.overlay,
    mixer: entry.mixer,
    chain: entry.chain,
  };
}

/** Keeps the panel-wide "now playing" bar in sync with the Bluetooth route. */
function syncMusicNowPlaying(state?: AudioRouteState): void {
  const active = state ?? (cached ? stateFromCache(cached) : null);
  if (active?.on && active.music === 'on') {
    setNowPlaying({ kind: 'music', title: 'Яндекс Музыка', detail: 'в наушниках' });
  } else {
    clearNowPlaying('music');
  }
}

export function audioRouteMusicMode(): MusicMode {
  return cached?.address && cached.overlay === 'on' ? 'on' : 'off';
}

export function preferSpeakerFor(address: string | null | undefined): void {
  if (address) speakerPreferred.add(address.toUpperCase());
}

export function clearSpeakerPreference(address?: string | null): void {
  if (address) speakerPreferred.delete(address.toUpperCase());
  else speakerPreferred.clear();
}

/** Drops the cached route answer, e.g. after the station was reconnected. */
export function invalidateAudioRouteCache(): void {
  cached = null;
  misses = 0;
  mixerMisses = 0;
  fireAttemptAt = 0;
}

let scriptAdapter: StationAdapter | null = null;

const MAC = /^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/;

async function ensureScript(adapter: StationAdapter): Promise<void> {
  if (scriptAdapter === adapter) return;
  await adapter.writeFile(SCRIPT_PATH, Buffer.from(ROUTE_SCRIPT), 0o755);
  scriptAdapter = adapter;
}

async function runRoute(adapter: StationAdapter, args: string, timeoutMs = 120_000): Promise<string> {
  await ensureScript(adapter);
  let result = await adapter.exec(`sh ${SCRIPT_PATH} ${args}`, { timeoutMs, maxBytes: 30_000 });
  let text = `${result.stdout}\n${result.stderr}`.replace(/\x1b\[[0-9;]*m/g, '').trim();
  if (/No such file|not found/i.test(text)) {
    // The station may have rebooted since the script was written: /tmp is a tmpfs.
    scriptAdapter = null;
    await ensureScript(adapter);
    result = await adapter.exec(`sh ${SCRIPT_PATH} ${args}`, { timeoutMs, maxBytes: 30_000 });
    text = `${result.stdout}\n${result.stderr}`.replace(/\x1b\[[0-9;]*m/g, '').trim();
  }
  return text;
}

function localBinDir(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'bin');
}

function mixerArch(raw: string): 'arm64' | 'arm' | 'amd64' | null {
  const arch = raw.trim().toLowerCase();
  if (/^(aarch64|arm64|armv8)/.test(arch)) return 'arm64';
  if (/^arm/.test(arch)) return 'arm';
  if (/^(x86_64|amd64)/.test(arch)) return 'amd64';
  return null;
}

/** Uploads the matching prebuilt mixer into /tmp when it is missing, truncated or from another build. */
async function ensureMixerBinary(adapter: StationAdapter): Promise<void> {
  let arch = mixerArch(connectionManager.getInfo()?.arch ?? '');
  if (!arch) {
    const probe = await adapter.exec('uname -m 2>/dev/null', { timeoutMs: 8_000, maxBytes: 2_000 });
    arch = mixerArch(probe.stdout);
  }
  if (!arch) {
    throw new AccError(
      'MIXER_UNSUPPORTED',
      'Не удалось определить архитектуру станции для микшера звука.',
      502,
    );
  }
  const local = path.join(localBinDir(), `acc-mixer-linux-${arch}`);
  if (!fs.existsSync(local)) {
    throw new AccError(
      'MIXER_MISSING',
      `В сборке панели нет микшера acc-mixer для архитектуры ${arch}. Переустановите релиз или пересоберите его: node scripts/build-station-mixer.mjs.`,
      500,
    );
  }
  const data = fs.readFileSync(local);
  const digest = createHash('sha256').update(data).digest('hex');
  const check = await adapter.exec(
    `if [ -x ${MIXER_REMOTE} ]; then sha256sum ${MIXER_REMOTE} 2>/dev/null || wc -c < ${MIXER_REMOTE}; else echo missing; fi`,
    { timeoutMs: 12_000, maxBytes: 2_000 },
  );
  const answer = check.stdout.trim();
  const remoteHash = /^([0-9a-f]{64})\b/i.exec(answer)?.[1]?.toLowerCase();
  if (remoteHash) {
    if (remoteHash === digest) return;
  } else if (/^\d+$/.test(answer) && Number(answer) === data.length) {
    return;
  }
  await adapter.writeFile(MIXER_REMOTE, data, 0o755);
  const mode = await adapter.exec(`chmod 755 ${MIXER_REMOTE} 2>/dev/null; true`, {
    timeoutMs: 8_000,
    maxBytes: 1_000,
  });
  if (mode.timedOut) {
    throw new AccError('MIXER_UPLOAD_FAILED', 'Не удалось выставить права на микшер станции.', 502);
  }
}

/** Reads the station's current route, remembering it so the status poll does not talk to the column. */
export async function audioRouteState(
  adapter: StationAdapter,
  maxAgeMs = 15_000,
): Promise<AudioRouteState> {
  if (cached && Date.now() - cached.at < maxAgeMs) {
    return stateFromCache(cached);
  }
  try {
    const text = await runRoute(adapter, 'state', 20_000);
    // An empty or truncated answer is not «route off»: a timed-out SSH read would otherwise look
    // like a free speaker and let the watchdog pile a second route on top of a working one.
    if (!/ACC_STATE (on|off)\b/i.test(text)) throw new Error('Нет ответа о состоянии маршрута');
    const match = /ACC_STATE on ([0-9A-F:]{17})/i.exec(text);
    const overlayMatch = /ACC_OVERLAY (on|off|bad)/i.exec(text);
    const mixerMatch = /ACC_MIXER ([a-z]+)/i.exec(text);
    const chainMatch = /ACC_CHAIN (ok|incomplete)/i.exec(text);
    const overlay = (overlayMatch?.[1].toLowerCase() ?? 'off') as OverlayHealth;
    const mixerRaw = mixerMatch?.[1].toLowerCase() ?? 'none';
    const mixer: MixerHealth =
      mixerRaw === 'ok' || mixerRaw === 'retry' || mixerRaw === 'dead' || mixerRaw === 'stale' || mixerRaw === 'starting'
        ? mixerRaw
        : 'none';
    const address = match ? match[1].toUpperCase() : null;
    cached = {
      address: match ? match[1].toUpperCase() : null,
      overlay,
      mixer: address ? (mixer === 'none' ? 'dead' : mixer) : 'none',
      chain: chainMatch?.[1] === 'ok' ? 'ok' : address ? 'incomplete' : 'ok',
      at: Date.now(),
    };
    syncMusicNowPlaying(stateFromCache(cached));
  } catch {
    // An unreachable column is not the same as «the route is off»; keep the last known answer.
    cached = cached ?? { address: null, overlay: 'off', mixer: 'none', chain: 'ok', at: Date.now() };
  }
  return stateFromCache(cached);
}

function routeError(text: string, address: string): string | null {
  if (/ACC_NOT_AUDIO/.test(text)) return null;
  if (/ACC_NO_A2DP/.test(text)) {
    return 'Колонка не подняла A2DP-профиль наушников, звук остался в колонке. Отключите наушники и подключите заново.';
  }
  if (/ACC_NO_LAYOUT/.test(text)) {
    return (
      'Прошивка держит вывод звука в файле, с которым панель работать не умеет, — звук остался в колонке. ' +
      'Этот случай добавляется по одному дампу конфига: напишите в поддержку, модель внесём.'
    );
  }
  if (/ACC_OVERLAY_UNSUPPORTED|ACC_OVERLAY_COPY_FAILED|ACC_OVERLAY_MOUNT_FAILED|ACC_OVERLAY_UMOUNT_FAILED/.test(text)) {
    return 'Не удалось перевести конфиг станции на отдельный канал музыки — маршрут выключен, звук остался в колонке.';
  }
  if (/ACC_NO_MIXER|ACC_MIXER_MKDIR_FAILED|ACC_MIXER_FAILED/.test(text)) {
    return 'Микшер звука не запустился на станции — маршрут выключен, звук остался в колонке. Подробности в /tmp/acc-mixer.log.';
  }
  if (/ACC_PLATFORMD_TIMEOUT|ACC_NO_PLATFORMD/.test(text)) {
    return 'Демон станции не перезапустился за отведённое время, маршрут откатан обратно. Попробуйте ещё раз через минуту.';
  }
  if (/ACC_MEDIAD_TIMEOUT|ACC_NO_MEDIAD/.test(text)) {
    return 'Медиа-демон станции не перезапустился, маршрут откатан обратно. Попробуйте ещё раз через минуту.';
  }
  if (/ACC_MOUNT_FAILED/.test(text)) {
    return 'Станция не позволила подменить свой конфиг ALSA — звук остался в колонке.';
  }
  if (/ACC_NO_ORIGINAL|ACC_WRITE_FAILED|ACC_BAD_ADDRESS/.test(text)) {
    return 'Станция не отдала свой файл громкости — переключить вывод не получилось.';
  }
  if (/ACC_RESTORE_FAILED/.test(text)) {
    return 'Не удалось вернуть файл вывода звука. Перезагрузите колонку.';
  }
  return null;
}

async function switchAudioToHeadphonesNow(
  adapter: StationAdapter,
  address: string,
): Promise<AudioRouteResult> {
  if (!MAC.test(address)) {
    return { on: false, address: null, restarted: false, error: 'Некорректный MAC-адрес устройства.' };
  }
  try {
    await ensureMixerBinary(adapter);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Не удалось подготовить микшер для станции.';
    return { on: false, address, restarted: false, error: message };
  }
  try {
    const text = await runRoute(adapter, `enable ${address}`, 240_000);
    if (/ACC_NOT_AUDIO/.test(text)) {
      return { on: false, address, restarted: false, skipped: true, music: 'off' };
    }
    const error = routeError(text, address);
    const complete = /ACC_ROUTE_ON/.test(text) && !/ACC_ROUTE_FAILED|ACC_ROLLED_BACK/.test(text);
    if (!complete) {
      cached = null;
      syncMusicNowPlaying();
      return {
        on: false,
        address,
        restarted: false,
        music: 'off',
        error: error ?? 'Станция не подтвердила включение маршрута — звук остался в колонке.',
      };
    }
    cached = { address, overlay: 'on', mixer: 'ok', chain: 'ok', at: Date.now() };
    misses = 0;
    mixerMisses = 0;
    speakerPreferred.delete(address);
    fireAttemptAt = 0;
    if (/ACC_BT_VOL_SKIPPED|ACC_BT_VOL_FAILED/.test(text)) {
      eventLog.append({
        level: 'warn',
        module: 'bluetooth',
        operation: 'audio-route',
        result: 'error',
        message: 'Не удалось выверить громкость наушников — регулирует только колонка',
      });
    }
    const state = stateFromCache(cached);
    syncMusicNowPlaying(state);
    return {
      on: true,
      address,
      restarted: /ACC_MEDIAD \d+/.test(text),
      music: 'on',
      mixer: 'ok',
    };
  } catch (error) {
    cached = null;
    const message = error instanceof Error ? error.message : 'Станция не ответила';
    return { on: false, address, restarted: false, music: 'off', error: message };
  }
}

export function switchAudioToHeadphones(
  adapter: StationAdapter,
  address: string,
): Promise<AudioRouteResult> {
  return exclusiveRoute(() => switchAudioToHeadphonesNow(adapter, address));
}

async function switchAudioToSpeakerNow(
  adapter: StationAdapter,
  options: { manual?: boolean; address?: string | null } = {},
): Promise<AudioRouteResult> {
  const previousAddress = options.address?.toUpperCase() ?? cached?.address ?? null;
  if (options.manual && previousAddress) speakerPreferred.add(previousAddress);
  const text = await runRoute(adapter, 'disable', 240_000);
  if (/ACC_RESTORE_FAILED|ACC_OVERLAY_UMOUNT_FAILED/.test(text)) {
    return {
      on: true,
      address: cached?.address ?? previousAddress,
      restarted: false,
      music: 'off',
      error: 'Не удалось вернуть файл вывода звука. Перезагрузите колонку.',
    };
  }
  const daemonFailed = /ACC_MEDIAD_TIMEOUT|ACC_NO_MEDIAD|ACC_PLATFORMD_TIMEOUT|ACC_NO_PLATFORMD/.test(text);
  cached = null;
  misses = 0;
  mixerMisses = 0;
  fireAttemptAt = 0;
  if (!daemonFailed) syncMusicNowPlaying();
  return {
    on: false,
    address: null,
    restarted: /ACC_(MEDIAD|PLATFORMD) \d+/.test(text),
    music: 'off',
    error: daemonFailed
      ? 'Файл вывода восстановлен, но демоны станции не перезапустились: звук вернётся в колонку после перезапуска станции.'
      : undefined,
  };
}

export function switchAudioToSpeaker(
  adapter: StationAdapter,
  options: { manual?: boolean; address?: string | null } = {},
): Promise<AudioRouteResult> {
  return exclusiveRoute(() => switchAudioToSpeakerNow(adapter, options));
}

async function deviceConnected(adapter: StationAdapter, address: string): Promise<boolean> {
  const info = await adapter.exec(`bluetoothctl info ${address} 2>/dev/null`, {
    timeoutMs: 15_000,
    maxBytes: 12_000,
  });
  return /Connected:\s*yes/i.test(info.stdout);
}

async function connectedAddresses(adapter: StationAdapter): Promise<string[]> {
  const result = await adapter.exec('bluetoothctl devices Connected 2>/dev/null', {
    timeoutMs: 12_000,
    maxBytes: 20_000,
  });
  const found = new Set<string>();
  for (const match of result.stdout.matchAll(/^Device\s+([0-9A-F:]{17})\b/gim)) {
    found.add(match[1].toUpperCase());
  }
  return [...found];
}

/** Devices BlueALSA can play into over A2DP right now. */
async function a2dpReadyAddresses(adapter: StationAdapter): Promise<string[]> {
  const result = await adapter.exec('bluealsa-aplay -L 2>/dev/null', {
    timeoutMs: 12_000,
    maxBytes: 40_000,
  });
  const found = new Set<string>();
  for (const match of result.stdout.matchAll(
    /DEV=([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}),PROFILE=a2dp/g,
  )) {
    found.add(match[1].toUpperCase());
  }
  return [...found];
}

/**
 * Keeps the unified route honest while the panel runs:
 * - headphones disappearing for two consecutive checks put the speaker back;
 * - a sick mixer is restarted once, and after a second failure the route is rebuilt or dropped;
 * - headphones that connect/reconnect on their own (including after a station reboot) get the
 *   unified route automatically, unless the user explicitly chose «Вернуть в колонку» for them.
 */
export function startAudioRouteWatchdog(): void {
  let ticking = false;
  const tick = async () => {
    if (ticking || activeRouteJobs > 0) return;
    ticking = true;
    try {
      const adapter = await connectionManager.awaitReady(4_000);
      let state = await audioRouteState(adapter, 0);

      if (state.on && state.address) {
        const address = state.address;
        const connected = await deviceConnected(adapter, address).catch(() => false);
        if (!connected) {
          misses += 1;
          if (misses >= 2) {
            eventLog.append({
              level: 'warn',
              module: 'bluetooth',
              operation: 'audio-route',
              result: 'error',
              message: `Наушники ${address} пропали — возвращаем звук в колонку`,
            });
            await switchAudioToSpeaker(adapter);
            misses = 0;
            mixerMisses = 0;
            speakerPreferred.delete(address);
          }
          return;
        }
        misses = 0;

        const baseHealthy = state.overlay === 'on' && state.chain === 'ok';
        if (baseHealthy && state.mixer === 'ok') {
          mixerMisses = 0;
          return;
        }
        if (baseHealthy) {
          // BlueALSA/aplay can hiccup without the Bluetooth link dropping. Restarting the Go daemon
          // keeps the FIFO inodes (and any blocked writers) intact and usually fixes it in ~1 s.
          const restart = await exclusiveRoute(() => runRoute(adapter, 'restart-mixer', 35_000)).catch(
            () => '',
          );
          state = await audioRouteState(adapter, 0);
          if (state.on && state.mixer === 'ok' && state.overlay === 'on' && state.chain === 'ok') {
            eventLog.append({
              level: 'warn',
              module: 'bluetooth',
              operation: 'audio-route',
              result: 'ok',
              message: 'Микшер звука был перезапущен — вывод в наушники восстановлен',
            });
            mixerMisses = 0;
            return;
          }
          if (/ACC_MIXER_STARTED/.test(restart)) mixerMisses = Math.max(1, mixerMisses);
        }
        mixerMisses += 1;
        if (mixerMisses >= 2) {
          eventLog.append({
            level: 'warn',
            module: 'bluetooth',
            operation: 'audio-route',
            result: 'error',
            message: `Маршрут звука в ${address} не восстанавливается — пересобираем вывод`,
          });
          const repaired = await switchAudioToHeadphones(adapter, address);
          if (repaired.on) {
            mixerMisses = 0;
            eventLog.append({
              level: 'success',
              module: 'bluetooth',
              operation: 'audio-route',
              result: 'ok',
              message: `Звук станции снова идёт в наушники ${address}`,
            });
          } else {
            eventLog.append({
              level: 'warn',
              module: 'bluetooth',
              operation: 'audio-route',
              result: 'error',
              message: `Не удалось восстановить маршрут в ${address} — возвращаем звук в колонку`,
            });
            await switchAudioToSpeaker(adapter);
            speakerPreferred.delete(address);
            misses = 0;
            mixerMisses = 0;
          }
        }
        return;
      }

      // No active route: look for headphones that connected on their own.
      const connected = await connectedAddresses(adapter).catch(() => [] as string[]);
      for (const address of [...speakerPreferred]) {
        if (!connected.includes(address)) speakerPreferred.delete(address);
      }
      if (!connected.length) return;
      const ready = await a2dpReadyAddresses(adapter).catch(() => [] as string[]);
      const candidate = connected.find((address) => ready.includes(address) && !speakerPreferred.has(address));
      if (!candidate) return;
      if (Date.now() < fireAttemptAt) return;
      fireAttemptAt = Date.now() + 120_000;
      const routed = await switchAudioToHeadphones(adapter, candidate);
      if (routed.on) {
        eventLog.append({
          level: 'success',
          module: 'bluetooth',
          operation: 'audio-route',
          result: 'ok',
          message: `Наушники ${candidate} подключены — голос, музыка и клипы направлены в них`,
        });
      } else {
        eventLog.append({
          level: 'warn',
          module: 'bluetooth',
          operation: 'audio-route',
          result: 'error',
          message: `Наушники ${candidate} подключены, но маршрут звука не включился: ${routed.error ?? 'неизвестная ошибка'}`,
        });
      }
    } catch {
      // Offline or busy column: the next tick will look again.
    } finally {
      ticking = false;
    }
  };
  setTimeout(() => void tick(), 20_000).unref();
  setInterval(() => void tick(), 20_000).unref();
}

/** Names of the FIFO sources, exported so deployment/tests share one list. */
export const MIXER_FIFO_SOURCES = MIXER_SOURCES;
export { ROUTE_MARK };
