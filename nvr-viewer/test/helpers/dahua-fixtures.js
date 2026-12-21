// Sample Dahua / CP Plus CGI responses (key=value lines). Values are fake.
const lines = (...l) => `${l.join('\r\n')}\r\n`;

export const SYSTEM_INFO = lines('deviceType=CP-UNR-4K2082-V2', 'processor=ST7108', 'serialNumber=8H0000000000000', 'updateSerial=CP-UNR-4K2082-V2');
export const DEVICE_TYPE = lines('type=CP-UNR-4K2041-V4');
export const SYSTEM_INFO_OEM = lines('deviceType=31', 'processor=ST7108', 'serialNumber=8H0000000000000', 'updateSerial=DHI-NVR2108HS-4KS3');
export const SOFTWARE_VERSION = lines('version=4.001.0000000.1.R,build:2021-03-05');
export const CHANNEL_TITLES = lines(
  'table.ChannelTitle[0].Name=Channel1', 'table.ChannelTitle[1].Name=Channel2',
  'table.ChannelTitle[2].Name=Channel3', 'table.ChannelTitle[3].Name=Channel4',
);
const video = (ch, fmt, codec, w, h, fps, rate, mode) => [
  `table.Encode[${ch}].${fmt}[0].Video.Compression=${codec}`, `table.Encode[${ch}].${fmt}[0].Video.Width=${w}`,
  `table.Encode[${ch}].${fmt}[0].Video.Height=${h}`, `table.Encode[${ch}].${fmt}[0].Video.FPS=${fps}`,
  `table.Encode[${ch}].${fmt}[0].Video.BitRate=${rate}`, `table.Encode[${ch}].${fmt}[0].Video.BitRateControl=${mode}`,
];
export const ENCODE = lines(
  ...video(0, 'MainFormat', 'H.265', 2688, 1520, 25, 4096, 'VBR'), ...video(0, 'ExtraFormat', 'H.264', 704, 576, 15, 512, 'CBR'),
  ...video(1, 'MainFormat', 'H.264', 1920, 1080, 25, 2048, 'CBR'), ...video(1, 'ExtraFormat', 'H.264', 352, 288, 15, 256, 'CBR'),
  'table.Encode[2].MainFormat[0].Video.Compression=H.265', 'table.Encode[2].MainFormat[0].Video.resolution=1080P',
  'table.Encode[2].ExtraFormat[0].Video.resolution=640x360',
);
const remote = (i, ip, enabled) => [
  `table.RemoteDevice.uuid:System_CONFIG_NETCAMERA_INFO_${i}.Address=${ip}`,
  `table.RemoteDevice.uuid:System_CONFIG_NETCAMERA_INFO_${i}.Enable=${enabled}`,
  `table.RemoteDevice.uuid:System_CONFIG_NETCAMERA_INFO_${i}.Port=37777`,
  `table.RemoteDevice.uuid:System_CONFIG_NETCAMERA_INFO_${i}.ProtocolType=Private`,
  `table.RemoteDevice.uuid:System_CONFIG_NETCAMERA_INFO_${i}.UserName=admin`,
];
export const REMOTE_DEVICES = lines(...remote(0, '192.168.1.108', true), ...remote(1, '192.168.1.109', true), ...remote(2, '192.168.1.110', true), ...remote(3, '0.0.0.0', false));
export const CAMERA_STATES = JSON.stringify({ states: [
  { channel: 0, connectionState: 'Connected' }, { channel: 1, connectionState: 'Connected' },
  { channel: 2, connectionState: 'Unconnect' }, { channel: 3, connectionState: 'Empty' },
] });
export const STORAGE = lines(
  'list.info[0].Detail[0].IsError=false', 'list.info[0].Detail[0].Path=/dev/sda1',
  'list.info[0].Detail[0].TotalBytes=1000068874240.000000', 'list.info[0].Detail[0].Type=ReadWrite',
  'list.info[0].Detail[0].UsedBytes=990068874240.000000', 'list.info[0].Name=/dev/sda', 'list.info[0].State=Success',
);
export const CURRENT_TIME = lines('result=2026-12-18 18:31:05');
export const NTP = lines('table.NTP.Enable=true', 'table.NTP.TimeZoneDesc=Kolkata');
export const NETWORK = lines('table.Network.DefaultInterface=eth0', 'table.Network.eth0.PhysicalAddress=3c:ef:8c:00:00:01');
export const ERROR_BODY = lines('Error', 'Bad Request!');
