import { describe, expect, it } from 'vitest';
import {
  filterSuppressedDuplicates,
  findSuppressedDuplicateIds,
  maskWpaConfig,
  normalizeBssid,
  parseScanResults,
  parseWifiRead,
  parseWpaLiveNetworks,
  parseWpaNetworks,
  parseWpaStatus,
  removeWpaNetwork,
  removeWpaNetworkBlock,
  upsertWpaNetwork,
  validateWifiInput,
} from '../server/wifi.ts';

const CONFIG = [
  'ctrl_interface=/var/run/wpa_supplicant',
  'update_config=1',
  '',
  'network={',
  '    ssid="Дом"',
  '    psk="home-pass-1"',
  '    key_mgmt=WPA-PSK',
  '    priority=5',
  '}',
  '',
  'network={',
  '    ssid=Guest',
  '    psk=guestpass',
  '    key_mgmt=WPA-PSK',
  '}',
  '',
].join('\n');

describe('wpa_supplicant.conf parsing', () => {
  it('reads the SSID and the real password of every network', () => {
    const networks = parseWpaNetworks(CONFIG);
    expect(networks).toHaveLength(2);
    expect(networks[0]).toMatchObject({ ssid: 'Дом', psk: 'home-pass-1', priority: 5 });
    expect(networks[1]).toMatchObject({ ssid: 'Guest', psk: 'guestpass' });
  });

  it('unquotes escaped quotes without eating the password', () => {
    const text = 'network={\n    ssid="Cafe \\"Best\\""\n    psk="a\\\\b\\"c"\n}\n';
    expect(parseWpaNetworks(text)[0]).toMatchObject({ ssid: 'Cafe "Best"', psk: 'a\\b"c' });
  });

  it('masks passwords for logs and the debug bundle', () => {
    const masked = maskWpaConfig(CONFIG);
    expect(masked).not.toContain('home-pass-1');
    expect(masked).not.toContain('guestpass');
    expect(masked.match(/psk="\*\*\*"/g)).toHaveLength(2);
  });
});

describe('editing the config', () => {
  it('adds a new network and keeps the existing ones byte for byte', () => {
    const next = upsertWpaNetwork(CONFIG, { ssid: 'Новая', password: 'new-pass-1', security: 'wpa2' });
    expect(next).toContain('ssid="Дом"');
    expect(next).toContain('ssid=Guest');
    expect(next).toContain('ssid="Новая"');
    expect(next).toContain('psk="new-pass-1"');
    expect(next.startsWith('ctrl_interface=/var/run/wpa_supplicant')).toBe(true);
  });

  it('replaces the password of the same SSID instead of adding a duplicate', () => {
    const next = upsertWpaNetwork(CONFIG, { ssid: 'Дом', password: 'home-pass-2', security: 'wpa2' });
    expect(next).toContain('psk="home-pass-2"');
    expect(next).not.toContain('home-pass-1');
    expect(parseWpaNetworks(next)).toHaveLength(2);
  });

  it('writes an open network without a password', () => {
    const next = upsertWpaNetwork(CONFIG, { ssid: 'Гостевая', security: 'open' });
    const block = next.slice(next.lastIndexOf('network={'));
    expect(block).toContain('key_mgmt=NONE');
    expect(block).not.toContain('psk=');
  });

  it('writes a WEP network with wep_key0 instead of a WPA psk', () => {
    const next = upsertWpaNetwork(CONFIG, { ssid: 'Old', password: 'abcde', security: 'wep' });
    const block = next.slice(next.lastIndexOf('network={'));
    expect(block).toContain('key_mgmt=NONE');
    expect(block).toContain('wep_key0="abcde"');
    expect(block).not.toContain('psk=');
  });

  it('removes only the named network', () => {
    const next = removeWpaNetwork(CONFIG, 'Дом');
    expect(next).not.toContain('Дом');
    expect(next).toContain('ssid=Guest');
  });

  it('creates a header when the file had none', () => {
    const next = upsertWpaNetwork('', { ssid: 'Home', password: '12345678', security: 'wpa2' });
    expect(next).toContain('ctrl_interface=/var/run/wpa_supplicant');
    expect(next).toContain('ssid="Home"');
  });
});

describe('password validation', () => {
  it('accepts a normal WPA passphrase and a 64-digit hex key', () => {
    expect(() => validateWifiInput({ ssid: 'Home', password: 'password1' })).not.toThrow();
    expect(() => validateWifiInput({ ssid: 'Home', password: 'a'.repeat(64) })).not.toThrow();
  });

  it('rejects a short password and a password for an open network', () => {
    expect(() => validateWifiInput({ ssid: 'Home', password: 'short' })).toThrow();
    expect(() => validateWifiInput({ ssid: 'Cafe', password: 'password1', security: 'open' })).toThrow();
  });

  it('accepts WEP keys of 5/13 characters or 10/26 hex digits and rejects other lengths', () => {
    expect(() => validateWifiInput({ ssid: 'Old', password: 'abcde', security: 'wep' })).not.toThrow();
    expect(() => validateWifiInput({ ssid: 'Old', password: 'abcdefghijklm', security: 'wep' })).not.toThrow();
    expect(() => validateWifiInput({ ssid: 'Old', password: '0123456789', security: 'wep' })).not.toThrow();
    expect(() => validateWifiInput({ ssid: 'Old', password: '12345', security: 'wep' })).not.toThrow();
    expect(() => validateWifiInput({ ssid: 'Old', password: 'wronglength', security: 'wep' })).toThrow();
  });

  it('rejects an empty or over-long SSID', () => {
    expect(() => validateWifiInput({ ssid: '', password: 'password1' })).toThrow();
    expect(() => validateWifiInput({ ssid: 'x'.repeat(33), password: 'password1' })).toThrow();
  });
});

describe('wpa_cli output', () => {
  it('keeps spaces inside the SSID', () => {
    expect(parseWpaStatus('wpa_state=COMPLETED\nssid=Моя сеть\nip_address=192.0.2.5')).toMatchObject({
      wpa_state: 'COMPLETED',
      ssid: 'Моя сеть',
      ip_address: '192.0.2.5',
    });
  });

  it('deduplicates scan results by SSID and keeps the strongest signal', () => {
    const text = [
      'Selected interface \'wlan0\'',
      'bssid / frequency / signal level / flags / ssid',
      'aa:bb:cc:dd:ee:01\t2412\t-70\t[WPA2-PSK-CCMP][ESS]\tHome',
      'aa:bb:cc:dd:ee:02\t2412\t-40\t[WPA2-PSK-CCMP][ESS]\tHome',
      'aa:bb:cc:dd:ee:03\t5180\t-55\t[WPA3-SAE-CCMP][ESS]\tOffice',
      'aa:bb:cc:dd:ee:04\t2437\t-60\t[ESS]\tCafe',
    ].join('\n');
    const networks = parseScanResults(text);
    expect(networks).toHaveLength(3);
    expect(networks[0]).toMatchObject({ ssid: 'Home', signal: -40, security: 'wpa2' });
    expect(networks.find((item) => item.ssid === 'Office')?.security).toBe('wpa3');
    expect(networks.find((item) => item.ssid === 'Cafe')?.security).toBe('open');
  });

  it('classifies WPA2-EAP as enterprise and WEP as wep', () => {
    const text = [
      'bssid / frequency / signal level / flags / ssid',
      'aa:bb:cc:dd:ee:05\t2412\t-50\t[WPA2-EAP-CCMP][ESS]\tCorp',
      'aa:bb:cc:dd:ee:06\t2412\t-60\t[WEP][ESS]\tLegacy',
    ].join('\n');
    const networks = parseScanResults(text);
    expect(networks.find((item) => item.ssid === 'Corp')?.security).toBe('enterprise');
    expect(networks.find((item) => item.ssid === 'Legacy')?.security).toBe('wep');
  });

  it('reads the connected SSID and its password from one station round-trip', () => {
    const output = [
      '@@ACC_IFACE',
      'wlan0',
      '@@ACC_CONF',
      '/bkupgrade/data/wpa_supplicant.conf',
      '@@ACC_CLI',
      '/usr/sbin/wpa_cli',
      '@@ACC_STATUS',
      'bssid=aa:bb:cc:dd:ee:02',
      'freq=2412',
      'ssid=Дом',
      'id=0',
      'wpa_state=COMPLETED',
      'ip_address=192.0.2.33',
      'key_mgmt=WPA2-PSK',
      '@@ACC_NETWORKS',
      'network id / ssid / bssid / flags',
      '0\tДом\tany\t[CURRENT]',
      '@@ACC_FILE',
      CONFIG,
      '@@ACC_END',
    ].join('\n');
    const { status } = parseWifiRead(output);
    expect(status.available).toBe(true);
    expect(status.interface).toBe('wlan0');
    expect(status.configPath).toBe('/bkupgrade/data/wpa_supplicant.conf');
    expect(status.connected).toMatchObject({ ssid: 'Дом', psk: 'home-pass-1', ip: '192.0.2.33' });
    expect(status.networks).toHaveLength(2);
  });

  it('reports no connection instead of pretending one when wpa_state is not COMPLETED', () => {
    const output = ['@@ACC_IFACE', 'wlan0', '@@ACC_CLI', '/usr/sbin/wpa_cli', '@@ACC_STATUS', 'wpa_state=SCANNING', '@@ACC_FILE', CONFIG, '@@ACC_END'].join('\n');
    expect(parseWifiRead(output).status.connected).toBeNull();
  });
});

describe('live networks and duplicate SSIDs', () => {
  it('parses wpa_cli list_networks including current and BSSID pins', () => {
    const live = parseWpaLiveNetworks([
      'network id / ssid / bssid / flags',
      '6\tSasha_5G\tany\t',
      '7\tSasha_5G\t5e:2b:48:b3:05:35\t[CURRENT]',
    ].join('\n'));
    expect(live).toEqual([
      { id: 6, ssid: 'Sasha_5G', bssid: null, flags: '' },
      { id: 7, ssid: 'Sasha_5G', bssid: '5e:2b:48:b3:05:35', flags: '[CURRENT]' },
    ]);
  });

  it('attaches network id, BSSID and current flag to each config block', () => {
    const config = [
      'network={',
      '    ssid="Sasha_5G"',
      '    psk="one"',
      '}',
      '',
      'network={',
      '    ssid="Sasha_5G"',
      '    psk="one"',
      '    bssid=5e:2b:48:b3:05:35',
      '}',
    ].join('\n');
    const live = parseWpaLiveNetworks('6\tSasha_5G\tany\t\n7\tSasha_5G\t5e:2b:48:b3:05:35\t[CURRENT]');
    const networks = parseWpaNetworks(config, live);
    expect(networks).toHaveLength(2);
    expect(networks[0]).toMatchObject({ networkId: 6, bssid: null, current: false });
    expect(networks[1]).toMatchObject({ networkId: 7, bssid: '5e:2b:48:b3:05:35', current: true });
  });

  it('collapses duplicate blocks when saving the same SSID again', () => {
    const duplicated = [
      'network={',
      '    ssid="Sasha_5G"',
      '    psk="old"',
      '    key_mgmt=WPA-PSK',
      '}',
      '',
      'network={',
      '    ssid="Sasha_5G"',
      '    psk="old"',
      '    key_mgmt=WPA-PSK',
      '}',
      '',
    ].join('\n');
    const next = upsertWpaNetwork(duplicated, { ssid: 'Sasha_5G', password: 'newpass99', security: 'wpa2' });
    expect(parseWpaNetworks(next)).toHaveLength(1);
    expect(next).toContain('psk="newpass99"');
    expect(next).not.toContain('psk="old"');
  });

  it('removes every block with the forgotten SSID', () => {
    const next = removeWpaNetwork(`${CONFIG}network={\n    ssid="Дом"\n    psk="again"\n}\n`, 'Дом');
    expect(parseWpaNetworks(next).map((item) => item.ssid)).toEqual(['Guest']);
  });

  it('removes one duplicate block by index and keeps the twin intact', () => {
    const duplicated = [
      'ctrl_interface=/var/run/wpa_supplicant',
      'update_config=1',
      '',
      'network={',
      '    ssid="Sasha_5G"',
      '    psk="one"',
      '}',
      '',
      'network={',
      '    ssid="Sasha_5G"',
      '    psk="one"',
      '    bssid=5e:2b:48:b3:05:35',
      '}',
      '',
    ].join('\n');
    const withoutPinned = removeWpaNetworkBlock(duplicated, 1, 'Sasha_5G');
    expect(parseWpaNetworks(withoutPinned)).toHaveLength(1);
    expect(withoutPinned).not.toContain('bssid=5e:2b:48:b3:05:35');
    expect(withoutPinned).toContain('ssid="Sasha_5G"');
    expect(removeWpaNetworkBlock(duplicated, 9, 'Sasha_5G')).toBe(duplicated);
    expect(removeWpaNetworkBlock(duplicated, 0, 'Other')).toBe(duplicated);
  });

  it('reads a pinned BSSID from the file even when no live entry matched', () => {
    const networks = parseWpaNetworks('network={\n    ssid="Sasha_5G"\n    bssid=5E:2B:48:B3:05:35\n}\n');
    expect(networks[0].bssid).toBe('5e:2b:48:b3:05:35');
    expect(normalizeBssid('any')).toBeNull();
  });

  it('hides a suppressed pinned duplicate while its generic twin stays visible', () => {
    const config = [
      'network={',
      '    ssid="Sasha_5G"',
      '    psk="sam12345"',
      '}',
      '',
      'network={',
      '    ssid="Sasha_5G"',
      '    psk="sam12345"',
      '    bssid=5e:2b:48:b3:05:35',
      '}',
    ].join('\n');
    const live = parseWpaLiveNetworks('6\tSasha_5G\tany\t[CURRENT]\n7\tSasha_5G\t5e:2b:48:b3:05:35\t');
    const networks = parseWpaNetworks(config, live);
    const suppressed = [{ ssid: 'Sasha_5G', bssid: '5E:2B:48:B3:05:35' }];
    const visible = filterSuppressedDuplicates(networks, suppressed);
    expect(visible.map((network) => network.networkId)).toEqual([6]);
    expect(visible[0].current).toBe(true);
    // Without the generic twin the pinned entry is the only way to see the network — keep it.
    expect(filterSuppressedDuplicates([networks[1]], suppressed).map((network) => network.networkId)).toEqual([7]);
    expect(filterSuppressedDuplicates(networks, [{ ssid: 'Sasha_5G', bssid: 'aa:bb:cc:dd:ee:ff' }])).toHaveLength(2);
  });

  it('picks only recreated suppressed ids that still have a visible twin to remove', () => {
    const live = parseWpaLiveNetworks(
      '6\tSasha_5G\tany\t[CURRENT]\n7\tSasha_5G\t5e:2b:48:b3:05:35\t\n8\tOther\t11:22:33:44:55:66\t',
    );
    expect(findSuppressedDuplicateIds(live, [{ ssid: 'Sasha_5G', bssid: '5e:2b:48:b3:05:35' }])).toEqual([7]);
    expect(findSuppressedDuplicateIds(live.slice(1), [{ ssid: 'Sasha_5G', bssid: '5e:2b:48:b3:05:35' }])).toEqual([]);
  });
});
