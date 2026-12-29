const ALLOWED_COMMANDS: RegExp[] = [
  /^uname( -[arm]){0,2}$/,
  /^(uptime|id|whoami|date|hostname)$/,
  /^df -[kh]$/,
  /^free$/,
  /^ps( aux)?$/,
  /^top -b -n 1$/,
  /^ls( -[a-zA-Z]+)?( \/[A-Za-z0-9_./@:-]+)*$/,
  /^cat \/proc\/(cpuinfo|meminfo|uptime|loadavg|mounts|mtd|version|partitions|devices)$/,
  /^cat \/proc\/net\/(wireless|dev)$/,
  /^cat \/sys\/class\/thermal\/thermal_zone\d+\/(type|temp)$/,
  /^cat \/system\/vendor\/quasar\/VERSION$/,
  /^cat \/etc\/asound\.conf$/,
  /^cat \/sys\/class\/leds\/[A-Za-z0-9:_-]+\/(brightness|trigger|max_brightness)$/,
  /^ls \/sys\/class\/leds$/,
  /^netstat -ln$/,
  /^ss -ln$/,
  /^amixer( sget Master| get Master)?$/,
  /^iptables -L -n$/,
  /^iwconfig$/,
  /^ifconfig$/,
  /^ip addr$/,
  /^lsusb$/,
  /^mount$/,
  /^cat \/sys\/class\/aml_info\/reboot_reason$/,
  /^q (version|full-info)$/,
  /^ip route( show)?$/,
  /^cat \/etc\/os-release$/,
  /^cat \/proc\/net\/(arp|tcp|udp)$/,
  /^cat \/proc\/interrupts$/,
  /^dmesg$/,
];

const SHELL_META = /[;&|><`$()\n\r]/;

export const MAX_COMMAND_LENGTH = 2000;
export const MAX_ALLOWLISTED_COMMAND_LENGTH = 300;

export function isAllowlistedCommand(command: string, allowlistEnabled = true): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (!allowlistEnabled) return trimmed.length <= MAX_COMMAND_LENGTH;
  if (trimmed.length > MAX_ALLOWLISTED_COMMAND_LENGTH) return false;
  if (SHELL_META.test(trimmed)) return false;
  return ALLOWED_COMMANDS.some((pattern) => pattern.test(trimmed));
}

export function redactCommand(command: string): string {
  return command
    .replace(/(password|passwd|pass|token|secret)([=: ]+)\S+/gi, '$1$2***')
    .slice(0, 500);
}

export function commandPreview(command: string): string {
  return redactCommand(command.trim());
}
