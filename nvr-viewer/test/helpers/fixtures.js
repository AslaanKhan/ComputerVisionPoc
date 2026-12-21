// Sample ISAPI responses shaped like Hikvision-platform NVR firmware. Values are fake.
const NS = 'xmlns="http://www.hikvision.com/ver20/XMLSchema"';

export const DEVICE_INFO_XML = `<?xml version="1.0" encoding="UTF-8"?>
<DeviceInfo version="2.0" ${NS}>
<deviceName>Network Video Recorder</deviceName>
<deviceID>48443400-0000-0000-0000-000000000000</deviceID>
<model>PT-NR3A32-M8</model>
<serialNumber>PT-NR3A32-M80000000000AA0000000</serialNumber>
<macAddress>00:11:22:33:44:55</macAddress>
<firmwareVersion>V4.63.010</firmwareVersion>
<firmwareReleasedDate>build 260211</firmwareReleasedDate>
<deviceType>NVR</deviceType>
</DeviceInfo>`;

export const INPUTS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<InputProxyChannelList version="2.0" ${NS}>
<InputProxyChannel><id>1</id><name>Gate</name>
<sourceInputPortDescriptor><proxyProtocol>HIKVISION</proxyProtocol><ipAddress>192.168.254.2</ipAddress><managePortNo>8000</managePortNo><userName>admin</userName></sourceInputPortDescriptor>
</InputProxyChannel>
<InputProxyChannel><id>2</id><name>Parking</name>
<sourceInputPortDescriptor><ipAddress>192.168.254.3</ipAddress></sourceInputPortDescriptor>
</InputProxyChannel>
<InputProxyChannel><id>3</id><name></name>
<sourceInputPortDescriptor><ipAddress>192.168.254.4</ipAddress></sourceInputPortDescriptor>
</InputProxyChannel>
</InputProxyChannelList>`;

export const STATUS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<InputProxyChannelStatusList version="2.0" ${NS}>
<InputProxyChannelStatus><id>1</id><online>true</online></InputProxyChannelStatus>
<InputProxyChannelStatus><id>2</id><online>true</online></InputProxyChannelStatus>
<InputProxyChannelStatus><id>3</id><online>false</online></InputProxyChannelStatus>
</InputProxyChannelStatusList>`;

const stream = (id, name, codec, w, h, fps, rate = '') => `<StreamingChannel><id>${id}</id><channelName>${name}</channelName>
<enabled>true</enabled><Video><enabled>true</enabled><videoCodecType>${codec}</videoCodecType>
<videoResolutionWidth>${w}</videoResolutionWidth><videoResolutionHeight>${h}</videoResolutionHeight>
${rate}<maxFrameRate>${fps}</maxFrameRate></Video></StreamingChannel>`;
const vbr = (cap) => `<videoQualityControlType>VBR</videoQualityControlType><vbrUpperCap>${cap}</vbrUpperCap>`;
const cbr = (rate) => `<videoQualityControlType>CBR</videoQualityControlType><constantBitRate>${rate}</constantBitRate>`;

export const STREAMS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<StreamingChannelList version="2.0" ${NS}>
${stream(101, 'Gate', 'H.265', 2560, 1440, 2000, vbr(4096))}
${stream(102, 'Gate', 'H.264', 640, 360, 2500, cbr(512))}
${stream(201, 'Parking', 'H.265', 1920, 1080, 2500)}
${stream(202, 'Parking', 'H.264', 640, 360, 2500)}
${stream(301, 'Camera 03', 'H.264', 1920, 1080, 2500)}
</StreamingChannelList>`;

export const SINGLE_STREAM_XML = `<StreamingChannelList ${NS}>${stream(101, 'Front', 'H.264', 1280, 720, 1500)}</StreamingChannelList>`;

export const STORAGE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<storage version="2.0" ${NS}>
<hddList>
<hdd><id>1</id><hddName>hdd1</hddName><hddType>SATA</hddType><status>ok</status><capacity>3815447</capacity><freeSpace>412160</freeSpace><property>RW</property></hdd>
<hdd><id>2</id><hddName>hdd2</hddName><hddType>SATA</hddType><status>unformatted</status><capacity>1907729</capacity><freeSpace>0</freeSpace><property>RW</property></hdd>
</hddList>
</storage>`;

export const TIME_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Time version="2.0" ${NS}>
<timeMode>NTP</timeMode>
<localTime>2026-12-18T18:20:05+05:30</localTime>
<timeZone>CST-5:30:00</timeZone>
</Time>`;

/** Smallest valid-looking JPEG: SOI ... EOI. */
export const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);
