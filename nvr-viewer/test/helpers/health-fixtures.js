// Hikvision health and settings answers, in the shapes of Hikvision's public ISAPI documentation
// (XML_WorkingStatus, XML_DeviceStatus, XML_TrackList, XML_MotionDetection, XML_ImageChannel,
// XML_VideoOverlay, XML_UserList, XML_NetworkInterfaceList). Addresses are documentation ranges.
const NS = 'xmlns="http://www.hikvision.com/ver20/XMLSchema"';

export const WORKING_STATUS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<WorkingStatus version="2.0" ${NS}>
  <devStatus>0</devStatus>
  <ChanStatus><chanNo>1</chanNo><enable>true</enable><online>1</online><record>1</record><signal>0</signal><linkNum>2</linkNum><bitRate>1024</bitRate></ChanStatus>
  <ChanStatus><chanNo>2</chanNo><enable>true</enable><online>0</online><record>0</record></ChanStatus>
  <ChanStatus><chanNo>x</chanNo><record>1</record></ChanStatus>
</WorkingStatus>`;

export const DEVICE_STATUS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<DeviceStatus version="2.0" ${NS}>
  <currentDeviceTime>2026-12-21T10:00:00+05:30</currentDeviceTime>
  <deviceUpTime>86400</deviceUpTime>
  <CPUList><CPU><cpuDescription>main</cpuDescription><cpuUtilization>23</cpuUtilization></CPU></CPUList>
  <MemoryList><Memory><memoryDescription>DDR</memoryDescription><memoryUsage>512.5</memoryUsage><memoryAvailable>1535.5</memoryAvailable></Memory></MemoryList>
  <TemperatureList><Temperature><description>board</description><deviceTemperature>48</deviceTemperature></Temperature></TemperatureList>
</DeviceStatus>`;

export const TRACKS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<TrackList version="2.0" ${NS}>
  <Track><id>101</id><Channel>101</Channel><Enable>true</Enable><LoopEnable>true</LoopEnable>
    <DefaultRecordingMode>CMR</DefaultRecordingMode>
    <TrackSchedule>
      <ScheduleBlock><ScheduleBlockGUID>{0}</ScheduleBlockGUID>
        <ScheduleAction><id>1</id><Actions><Record>true</Record><ActionRecordingMode>CMR</ActionRecordingMode></Actions></ScheduleAction>
        <ScheduleAction><id>2</id><Actions><Record>true</Record><ActionRecordingMode>MOTION</ActionRecordingMode></Actions></ScheduleAction>
      </ScheduleBlock>
    </TrackSchedule>
  </Track>
  <Track><id>102</id><Channel>102</Channel><Enable>true</Enable></Track>
  <Track><id>201</id><Channel>201</Channel><Enable>false</Enable><DefaultRecordingMode>EDR</DefaultRecordingMode></Track>
</TrackList>`;

export const MOTION_XML = `<?xml version="1.0" encoding="UTF-8"?>
<MotionDetection version="2.0" ${NS}>
  <enabled>true</enabled><regionType>grid</regionType>
  <MotionDetectionLayout><sensitivityLevel>60</sensitivityLevel><layout><gridMap>fffffcfffffc</gridMap></layout></MotionDetectionLayout>
</MotionDetection>`;

export const IMAGE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<ImageChannel version="2.0" ${NS}>
  <id>1</id><enabled>true</enabled>
  <Color><brightnessLevel>50</brightnessLevel><contrastLevel>48</contrastLevel><saturationLevel>50</saturationLevel></Color>
  <IrcutFilter><IrcutFilterType>auto</IrcutFilterType></IrcutFilter>
  <WDR><mode>close</mode></WDR>
  <BLC><enabled>false</enabled></BLC>
</ImageChannel>`;

export const OVERLAYS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<VideoOverlay version="2.0" ${NS}>
  <TextOverlayList>
    <TextOverlay><id>1</id><enabled>true</enabled><displayText>Gate</displayText></TextOverlay>
    <TextOverlay><id>2</id><enabled>false</enabled><displayText>hidden</displayText></TextOverlay>
  </TextOverlayList>
  <DateTimeOverlay><enabled>true</enabled><dateStyle>YYYY-MM-DD</dateStyle><timeStyle>24hour</timeStyle></DateTimeOverlay>
  <channelNameOverlay><enabled>false</enabled></channelNameOverlay>
</VideoOverlay>`;

export const USERS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<UserList version="2.0" ${NS}>
  <User><id>1</id><userName>admin</userName><password>NeverShowMe1!</password><userLevel>Administrator</userLevel></User>
  <User><id>2</id><userName>viewer</userName><userLevel>Viewer</userLevel></User>
</UserList>`;

export const NETWORK_XML = `<?xml version="1.0" encoding="UTF-8"?>
<NetworkInterfaceList version="2.0" ${NS}>
  <NetworkInterface><id>1</id>
    <IPAddress><ipVersion>v4</ipVersion><addressingType>static</addressingType><ipAddress>192.0.2.64</ipAddress><subnetMask>255.255.255.0</subnetMask>
      <DefaultGateway><ipAddress>192.0.2.1</ipAddress></DefaultGateway><PrimaryDNS><ipAddress>192.0.2.53</ipAddress></PrimaryDNS></IPAddress>
    <Link><MACAddress>00:00:5e:00:53:01</MACAddress><autoNegotiation>true</autoNegotiation><speed>1000</speed><duplex>full</duplex><MTU>1500</MTU></Link>
  </NetworkInterface>
</NetworkInterfaceList>`;

export const STORAGE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<storage version="2.0" ${NS}><hddList><hdd><id>1</id><hddName>hdd1</hddName><hddType>SATA</hddType><status>ok</status>
<capacity>3815447</capacity><freeSpace>0</freeSpace><property>RW</property></hdd></hddList></storage>`;

export const STREAMS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<StreamingChannelList version="2.0" ${NS}>
  <StreamingChannel><id>301</id><Video><videoCodecType>H.265</videoCodecType><videoResolutionWidth>1920</videoResolutionWidth><videoResolutionHeight>1080</videoResolutionHeight><maxFrameRate>1500</maxFrameRate><vbrUpperCap>2048</vbrUpperCap><videoQualityControlType>VBR</videoQualityControlType></Video></StreamingChannel>
  <StreamingChannel><id>302</id><Video><videoCodecType>H.264</videoCodecType><videoResolutionWidth>640</videoResolutionWidth><videoResolutionHeight>360</videoResolutionHeight><maxFrameRate>1500</maxFrameRate><constantBitRate>512</constantBitRate><videoQualityControlType>CBR</videoQualityControlType></Video></StreamingChannel>
</StreamingChannelList>`;
