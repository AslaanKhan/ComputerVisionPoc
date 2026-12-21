// Recorder log answers for the event tests. Hikvision: CMSearchResult/logDescriptor as in
// Hikvision's public ISAPI documentation (POST /ISAPI/ContentMgmt/logSearch); field names vary by
// firmware, so one item uses chanNo. CP Plus: log.doSeekFind items in the shape a real recorder
// gave on 2026-12-21 (investigation/ev5), with documentation addresses.

const hkItem = (metaId, time, channelTag = '') => '<searchMatchItem><logDescriptor>'
  + `<metaId>${metaId}</metaId>${time ? `<StartDateTime>${time}</StartDateTime>` : ''}`
  + `<localID>1</localID><userName></userName><ipAddress></ipAddress>${channelTag}<infoContent></infoContent>`
  + '</logDescriptor></searchMatchItem>';

const hkResult = (status, items) => '<?xml version="1.0" encoding="UTF-8"?>'
  + '<CMSearchResult version="2.0" xmlns="http://www.hikvision.com/ver20/XMLSchema">'
  + '<searchID>{C0FFEE00-0000-0000-0000-000000000000}</searchID><responseStatus>true</responseStatus>'
  + `<responseStatusStrg>${status}</responseStatusStrg><numOfMatches>${items.length}</numOfMatches>`
  + `<matchList>${items.join('')}</matchList></CMSearchResult>`;

export const HK_LOG_PAGE_XML = hkResult('OK', [
  hkItem('log.hikvision.com/Alarm/motionStart', '2026-12-21T10:15:00Z', '<channelNo>3</channelNo>'),
  hkItem('log.hikvision.com/Alarm/motionStop', '2026-12-21T10:15:30+05:30', '<channelNo>3</channelNo>'),
  hkItem('log.hikvision.com/Alarm/motionStart', ''),
  hkItem('log.hikvision.com/Exception/videoLoss', '2026-12-21T11:00:00', '<chanNo>5</chanNo>'),
]);

export const HK_LOG_MORE_XML = hkResult('MORE', [
  hkItem('log.hikvision.com/Alarm/motionStart', '2026-12-21T08:00:00Z', '<channelNo>1</channelNo>'),
]);

export const HK_LOG_LAST_XML = hkResult('NO MATCHES', [
  hkItem('log.hikvision.com/Alarm/motionStop', '2026-12-21T08:00:20Z', '<channelNo>1</channelNo>'),
]);

export const HK_LOG_NONE_XML = hkResult('NO MATCHES', []);

export const CP_LOG_ITEMS = Object.freeze([
  { Time: '2026-12-21 11:35:01', Type: 'Motion Detection', User: 'admin', Detail: 'Event Type:Motion Detection\nChannel:1\nEvent Action:Event Start\nStart Time:2026-12-21 11:35:01\n\n' },
  { Time: '2026-12-21 11:37:53', Type: 'Over Temperature', Detail: 'Event Type:Temperature Alarm\nLocation:CPU\nTemperature:80.00 \u00e2\u0084\u0083\n\n' },
  { Time: '2026-12-21 11:41:12', Type: 'User logged in.', User: 'admin', Detail: 'Group Name:admin\nIP Address:192.0.2.30\nUsername:admin\nTime:2026-12-21 11:41:12\n\n' },
  { Time: '2026-12-21 11:35:11', Type: 'Motion Detection', User: 'admin', Detail: 'Event Type:Motion Detection\nChannel:1\nEvent Action:Event End\nEnd Time:2026-12-21 11:35:11\n\n' },
]);
