// Sample answers from single IP cameras (not recorders). Values are fake.
const NS = 'xmlns="http://www.hikvision.com/ver20/XMLSchema"';
const lines = (...l) => `${l.join('\r\n')}\r\n`;

/** Hikvision camera deviceInfo: deviceType IPCamera, no recorder endpoints. */
export const HIK_CAMERA_INFO_XML = `<?xml version="1.0" encoding="UTF-8"?>
<DeviceInfo version="2.0" ${NS}>
<deviceName>Front Door</deviceName>
<deviceID>a1b2c3d4-0000-0000-0000-000000000000</deviceID>
<model>DS-2CD2143G2-I</model>
<serialNumber>DS-2CD2143G2-I20230101AAWRJ00000000</serialNumber>
<macAddress>bc:ba:c2:00:00:01</macAddress>
<firmwareVersion>V5.7.12</firmwareVersion>
<firmwareReleasedDate>build 230215</firmwareReleasedDate>
<deviceType>IPCamera</deviceType>
</DeviceInfo>`;

const hikStream = (id, codec, w, h, fps) => `<StreamingChannel><id>${id}</id><channelName>Camera 01</channelName>
<enabled>true</enabled><Video><enabled>true</enabled><videoCodecType>${codec}</videoCodecType>
<videoResolutionWidth>${w}</videoResolutionWidth><videoResolutionHeight>${h}</videoResolutionHeight>
<maxFrameRate>${fps}</maxFrameRate></Video></StreamingChannel>`;

/** The camera's own streams: 101 main, 102 sub. */
export const HIK_CAMERA_STREAMS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<StreamingChannelList version="2.0" ${NS}>
${hikStream(101, 'H.265', 2688, 1520, 2500)}
${hikStream(102, 'H.264', 640, 480, 1500)}
</StreamingChannelList>`;

/** Dahua camera CGI answers. */
export const DAHUA_CAMERA_SYSTEM_INFO = lines(
  'deviceType=IPC-HDW2431T-AS-S2', 'processor=S2LM', 'serialNumber=7J0000000000000', 'updateSerial=IPC-HDW2431T-AS-S2',
);
export const DAHUA_CAMERA_DEVICE_TYPE = lines('type=DH-IPC-HDW2431TP-AS-S2');
export const DAHUA_CAMERA_VERSION = lines('version=2.800.0000000.25.R,build:2022-08-26');
export const DAHUA_CAMERA_TITLES = lines('table.ChannelTitle[0].Name=Back Gate');
export const DAHUA_CAMERA_ENCODE = lines(
  'table.Encode[0].MainFormat[0].Video.Compression=H.265', 'table.Encode[0].MainFormat[0].Video.Width=2688',
  'table.Encode[0].MainFormat[0].Video.Height=1520', 'table.Encode[0].MainFormat[0].Video.FPS=20',
  'table.Encode[0].ExtraFormat[0].Video.Compression=H.264', 'table.Encode[0].ExtraFormat[0].Video.Width=704',
  'table.Encode[0].ExtraFormat[0].Video.Height=576', 'table.Encode[0].ExtraFormat[0].Video.FPS=15',
);
export const DAHUA_CAMERA_MACHINE_NAME = lines('name=Back Gate Cam');
export const DAHUA_CAMERA_VIDEO_INPUTS = lines('result=1');
export const DAHUA_CAMERA_NETWORK = lines('table.Network.DefaultInterface=eth0', 'table.Network.eth0.PhysicalAddress=3c:ef:8c:00:00:02');
export const DAHUA_CAMERA_TIME = lines('result=2026-12-19 10:15:00');
