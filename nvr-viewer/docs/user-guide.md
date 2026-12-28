# NVR Viewer: user guide

NVR Viewer lets you watch your security cameras in a web browser. It connects to the box that
records your cameras. That box is called an NVR or DVR. In this guide we call it the
**recorder**.

You can watch live video, look back at recordings, bookmark a moment, save a piece of video (or
pack it with a certificate to hand over), and check that the recorders and their disks are
working. It works with **Hikvision** recorders (also sold as Prama
and HiLook) and **CP Plus** recorders (also Dahua). The recorder can be in the same building or
at another site.

**Contents**

1. [Signing in](#1-signing-in)
2. [Live view](#2-live-view)
3. [Recordings](#3-recordings)
4. [Health: is everything working?](#4-health-is-everything-working)
5. [Changing recorder settings (with backup and undo)](#5-changing-recorder-settings-with-backup-and-undo)
6. [What each brand supports](#6-what-each-brand-supports)
7. [Common problems](#7-common-problems)
8. [For the administrator](#8-for-the-administrator)
9. [Wall tours, pop-outs and instant replay](#9-wall-tours-pop-outs-and-instant-replay)
10. [Coming soon](#10-coming-soon)

**Which browser?** Use Google Chrome, Microsoft Edge or Brave on a computer. They play the
video most smoothly. Other browsers work too, but the server works harder for them, and
**High** quality may stay black (see [Common problems](#7-common-problems)).

---

## 1. Signing in

There is one login for the app. Your administrator gives you the address, the user name and the
password.

1. Open your browser.
2. Type the address your administrator gave you, for example `https://your-server-address/`.
3. The browser shows a small **Sign in** box. It comes from the browser itself, not from the app.
4. Type the user name and the password, then press **Sign in** (some browsers say **OK**).
5. The app opens on **Home**.

Good to know:

- If the browser says **"Your connection is not private"** the first time, ask your
  administrator before you continue. This warning is expected while the server has no web
  address (domain) of its own yet. Your administrator can tell you whether it is safe to
  continue.
- If the password is wrong, the sign-in box simply appears again.
- If you ticked "save password" in the browser, it may sign you in by itself next time.

**Signing out**

The app has no **Sign out** button. The browser keeps you signed in until you close it.

1. Close **every** window of the browser (not only the tab).
2. On a shared computer, also remove the saved password from the browser's password settings.

The next person who opens the app must then type the password again.

---

## 2. Live view

The app has these sections in the bar on the left: **Home**, **Live**, **Recordings**,
**Settings** and **Status & help**. Click **Live** to watch your cameras. On a phone the bar is at
the bottom with **Home**, **Live** and **Recordings**; everything else is under **More**.

### The camera list

On the left of the Live page is the list **Recorders & cameras**. Each recorder has its cameras
underneath. A camera that sends no video is marked **Offline**.

- To find a camera quickly, type part of its name in **Find a camera**.
- The button to hide or show this list is at the top left (the panel icon).

### Putting cameras on the screen

The video area is called the **wall**. Each box on the wall is a **tile**.

- **Drag** a camera from the list onto a tile.
- Or **click a tile** to select it, then **click a camera** in the list.
- To show only one recorder's cameras: click **⋯** next to the recorder, then
  **Show only these cameras**. (On **Home**, the **Watch** button next to a recorder does the
  same.)

### Choosing a layout (how many tiles)

1. Click the **Layout** button at the top (it shows the current layout, for example **2 × 2**).
2. Choose one of:
   - **One camera**, **2 × 2**, **3 × 3** or **4 × 4**;
   - **1 big + 2**, **1 big + 3**, **1 big + 5** or **1 big + 7** (one large tile and small
     ones around it).
3. To draw your own layout, choose **Customise layout…**. Drag a tile to move it, pull its
   corner to make it bigger or smaller, and press **Use this layout**. You can have up to 25
   tiles.

If you have more cameras than tiles, arrows appear at the top (**Previous cameras** and
**Next cameras**) with a page number such as **1 / 3**.

### Saving a view

A **view** is a saved arrangement of cameras and layout, for example "Shop floor".

1. Put the cameras where you want them.
2. Click the view button at the top (it says **All cameras** at first).
3. Choose **Save as view…**, type a name and press **Save view**.

To open it later, choose it from the same button. **All cameras** always shows every camera.
Views are kept on the server, so they also appear for others who sign in.

### Picture quality

At the top there are two buttons:

- **Standard**: lighter video. Best when you watch many cameras at once.
- **High**: full detail. It is used when you watch one camera, up to 4 tiles, or the big tile of
  a "1 big +" layout. Small tiles stay on Standard so they start quickly.

### One camera large, and full screen

- **Double-click** a tile, or press **Enlarge** on it, to show that camera alone in high
  quality. Press **Back to grid** to return.
- On a **phone**, the enlarged camera fills the screen like a video player, upright or sideways. A tap
  shows or hides the buttons, two fingers zoom in, and the arrow at the top left (or the phone's own
  back) returns to all cameras.
- Press **Full screen** at the top right (or the **F** key) to show only the video. Press
  **Esc**, or **Exit full screen**, to see the menus again.

### Buttons on each tile

Move the mouse over a tile to see its buttons. Not every button appears on every camera.

| Button | What it does |
| --- | --- |
| **Sound** | Turns on the camera's sound. Only one camera is heard at a time. Shown only on cameras that send sound. |
| **Move** | Opens a pad to turn and zoom the camera itself. Shown only on cameras that can move. Hold an arrow to turn; the camera stops when you let go. |
| **+** / **−** (magnifier) | Zooms into the picture on your screen. You can also scroll on the picture, and drag to look around. Click the badge that shows the zoom (for example **2.0×**) to see the whole picture again. This does not move the camera. |
| **Pause** / **Play** | Pauses one camera. A paused camera keeps its last picture and sends no video until you press **Play**. |
| **Record** | Records a short clip of this camera. Press it again to stop; the clip then downloads. It also appears under **Recordings › Saved videos**. |
| **Save picture** | Saves a full-size picture of the camera to your computer. |
| **Open** | Opens a full-size picture in a new browser tab. |
| **Enlarge** / **Back to grid** | Shows this camera alone, or goes back to the wall. |
| **i** (top right) | Shows details of the camera, including **What this camera can do**. |

Small icons on each camera show what it can do: a speaker (sound), four arrows (it can turn)
and a magnifier (it can zoom by itself). No icon means it cannot.

### More buttons at the top

- **Pause all** / **Play all**: pauses or plays every camera on the wall.
- **Reload**: asks the recorders for their cameras again. Use it if tiles look stuck.
- The moon icon changes between dark and light colours.

### Keyboard shortcuts (Live)

Press **?** at any time to see this list in the app.

| Key | What it does |
| --- | --- |
| **1**, **4**, **9**, **0** | Show 1, 4, 9 or 16 cameras (**0** means 16) |
| **F** | Full screen on or off |
| Arrow keys | Move between cameras; going past the edge shows the next or previous page |
| **Enter** | Enlarge the selected camera, or go back to the wall |
| **P** | Pause or play the selected camera |
| **Esc** | Close details, or leave full screen |

Note: if the browser tab is hidden for about 30 seconds (you switch to another tab or minimise
the window), live video stops to save internet data. It starts again when you come back.

---

## 3. Recordings

Recordings stay on the recorder. The app asks the recorder for them when you want to watch.

Click **Recordings** in the left bar. The page has tabs at the top: **Timeline** (the usual
view), **Events**, **Bookmarks** and **Several cameras**.

### Finding a recording

1. Choose the **Recorder**.
2. Choose the **Camera**. (With **All cameras** you see one bar per camera, but you cannot play
   until you click one.)
3. Choose the **Day**. Use the date box, or the **‹** and **›** buttons for the day before or
   after.
4. The **day bar** under the picture shows the whole day, from midnight to midnight. Coloured
   parts are times with video. Grey gaps had no recording.

The colours on the day bar mean:

| Colour key | Meaning |
| --- | --- |
| **Recorded** | Normal, continuous recording |
| **Motion** | Recorded because something moved |
| **Smart event** | Recorded because of an event the recorder itself raised, such as a line crossed |
| **Alarm** | Recorded because of an alarm input |

### The calendar: which days have recordings

Next to the day bar is a month calendar.

- Days with recordings have a **dot** ("Has recordings").
- Today has a ring around it.
- Use **‹** and **›** to change the month.
- Click a day to open it.

The calendar works for one camera at a time. With **All cameras** chosen it says
"Choose one camera to see which days have recordings."

### Playing

1. Click the day bar at the moment you want to see. The video plays from there.
2. Use the buttons under the picture:
   - **Play** / **Pause**;
   - **−5 min**, **−30 s**, **+30 s**, **+5 min** to jump back or forward;
   - **−** and **+** to zoom into the picture (or scroll on it).
3. To start from an exact time, type it in **Go to** and press **Go** (or Enter). If nothing was
   recorded just then, it plays from the next recording and says so.
4. The clock next to the buttons shows the time of the picture you see.

It can take a few seconds before the picture starts. The page says "Asking the recorder for the
recording…" meanwhile.

### Playback speed

The speed list next to the buttons goes from **1/8×** to **8×**, and playback can change speed at
any moment. This works for recorders that are connected through the server, Hikvision and CP Plus.

**Hold to go faster:** press and hold the picture (or hold **Space**) to play at **2×**; let go and
the speed is as before. Held at 2× or 4×, it plays twice as fast as that.

What you watched stays on the server for about 15 minutes, so going back over it is instant and does
not ask the recorder again. After that the copy is deleted.

- A Hikvision recorder added in the desktop app **on your own network** still plays at normal speed.
  Save the part you need (see below) to watch it faster.
- Some browsers, such as Microsoft Edge on some computers, cannot play a camera's H.265 video. The
  server then converts it, with a somewhat smaller picture. It does this for two people at a time.

### Full screen

Press the **full screen** button on the corner of the picture (or **F**, or double-click the middle
of the picture). The controls go away by themselves after 3 seconds, also while it is paused, so the
whole picture can be seen. Move the mouse to bring them back; on a phone, a tap shows or hides them.

| To | On a computer | On a phone |
|---|---|---|
| Play or pause | Click the picture, or **Space** | Tap the picture, then the big button |
| Go back or forward 15 seconds | **←** / **→** (with **Shift**: a minute), or double-click the left or right side | Double-tap the left or right side; more taps add up |
| Play at 2× for a moment | Hold the picture, or hold **Space** | Hold the picture |
| Go to any day and time | Click the clock at the top (or **G**), then type the time or click the day bar | Tap the clock at the top, then pick the time or tap the day bar |
| Move through time | Drag the timeline | Drag the timeline, or swipe across the picture |
| Move slowly | Pull up while dragging the timeline | The same |
| Zoom into the picture | Mouse wheel over it | Pinch |
| Show more or less time | Mouse wheel over the timeline, or the magnifier buttons | Pinch the timeline |

The buttons above the timeline go to the event before or after, bookmark the moment, save the
picture, and download a part. For a download, set **From** and **To**, or drag the two orange
handles, then press **Download**: the file downloads by itself when it is ready. A part can be up to
30 minutes. A Hikvision sends at normal speed, so 5 minutes of recording take about 5 minutes.

A recording plays on by itself from one recorded part to the next.

### Other angles

When other cameras see the same place, **Other angles** under the day bar offers them. They stay
still until you press **Play** on one: it then plays the same moment as the recording above, small
and without sound, until you press **Stop**. **Open** goes over to that camera at that moment.
**Hide** puts the section away until you press **Show**.

The section appears only for cameras that have other angles. People who manage the recorder set them:
choose one camera, press **Choose other angles** beside the day bar, tick the cameras that see the
same place, and press **Save**.

### Marks on the day bar (events and bookmarks)

When one camera and one day are chosen, small marks appear just above the day bar:

- **Event marks** show what the recorder wrote in its log for this camera: motion, alarms,
  camera problems and so on. Events of one kind that are close together share one mark.
- **Bookmark marks** show the moments you or others marked on this camera (see below).

Point at a mark to read what it is. Click it to play from there. An event plays from a few
seconds before it, so you see what led up to it.

Under the day bar, the **Events on the bar** list picks which events are shown: **All events**,
**Motion**, **Alarms and smart events**, **Video loss and camera problems**, **Disk,
temperature and recorder**, or **No events**. The text next to it says how many events are on
the bar.

### Bookmarks: marking a moment

A bookmark is a moment (or a stretch of time) with a short note, such as "Van at the gate".

To add one:

1. Choose one camera and play the recording near the moment.
2. Press **Bookmark this moment** under the day bar.
3. **From** is filled in with the time you are watching. Change it if needed.
4. To mark a stretch of time instead of one moment, fill in **To (optional)**. It must be later
   on the same day.
5. Type a **Note** (up to 1,000 characters; leave out the < and > signs).
6. Press **Save bookmark**.

The **Bookmarks** tab lists every bookmark of the chosen recorder, newest first. Each one has
these buttons:

- **Play**: opens the Timeline and plays from that moment.
- **Copy link**: copies a link that opens this moment of the recording. Send it to a colleague.
  They still have to sign in to see it.
- **Edit**: change the times or the note, then press **Save changes**.
- **Delete**: removes the bookmark. The recording itself is not changed.

Bookmarks are kept on the server and visible to everyone who signs in. They point at the
recording on the recorder: when the recorder overwrites old video, the bookmark stays but there
is nothing left to play. To keep the video itself, save it (below) or make an evidence pack.

### Saving a clip (Save as MP4)

Under the day bar is **Save part of this recording**.

1. Play the recording near the moment you need.
2. Fill in **From** and **To** (times on the same day). Or press **From the playhead** to start
   at the current moment, for one minute.
3. Press **Save as MP4**.
4. The page says "Saving. It appears below; download it when it is ready."
5. When it is ready, it is listed under **Saved videos**.

### Saved videos

The **Saved videos** list holds every video saved on the server: parts of recordings and clips
recorded on Live. Each one has these buttons:

- **Play**: plays it in the page. Use **Slower** and **Faster** for the speed, and the
  one-picture-back and one-picture-forward buttons while it is paused.
- **Download**: saves the MP4 file to your computer.
- **Evidence pack**: makes a pack to hand over (see below). Shown on saved parts of recordings,
  not on clips recorded on Live.
- **Delete**: removes it from the server.
- **Stop**: shown while a video is still being saved.

Saved videos are on the server and visible to everyone who signs in. There is a limit to the
space they may use. Download the videos you need to keep, then delete them.

### Evidence packs: video to hand over

An evidence pack is one zip file you can give to the police, an insurer or a lawyer. It is made
from a saved part of a recording and shows that the video has not been changed since it was
exported.

To make one:

1. Save the part of the recording you need (see **Save as MP4** above) and wait until it is
   ready.
2. In **Saved videos**, press **Evidence pack** next to it.
3. Type your name in **Exported by**.
4. If you want the camera, recorder, times and your name written on the picture, tick **Add a
   visible watermark**. This takes longer. If the box cannot be ticked, the page says "A
   watermark is not available on this server." The pack is complete without it.
5. Press **Make evidence pack**.
6. The pack appears under **Evidence packs**. It says what it is doing ("Fingerprinting the
   video…", "Packing…") and then **Ready**.
7. Press **Download** to save the zip file to your computer.

What is in the pack:

- **The original video**, exactly as it was saved from the recorder.
- **A watermarked copy**, only if you ticked the box. The original is still included,
  unchanged.
- **The export certificate** (`certificate.html`): a page you can open in a browser and print.
  It says which recorder and camera the video comes from, the time asked for and the time the
  video really holds (on the recorder's own clock), who exported it and when. A video starts on
  a whole picture, so a CP Plus video may start up to 4 seconds before the time asked for: the
  certificate gives the time of its first picture. Where that time is not known (Hikvision),
  it says the range is approximate.
- **A fingerprint of every file** (in the certificate and in `SHA256SUMS.txt`). A fingerprint
  is a long code worked out from the file. If anyone changes even a small part of the video,
  its fingerprint no longer matches. The certificate says how to check it.
- The same certificate for computers (`certificate.json`).

The name in **Exported by** is what the person typed. The app does not check it.

Evidence packs are kept on the server and visible to everyone who signs in, up to 50 packs.
**Delete** removes a pack; the saved video stays. Download the packs you need, then delete them.

### Events

The **Events** tab lists what the recorder wrote in its own log on the chosen day: motion,
alarms, camera and network problems, disk and temperature warnings. Use **Show** to pick a kind
of event, and **Refresh** to read the log again.

Click an event to play its recording from just before it. This works when the recorder's
recordings can be played here, and only for events that name a camera. Other events are listed
without a link.

### Several cameras together

The **Several cameras** tab plays 2 to 4 cameras of one recorder side by side, on one clock.

1. Tick 2 to 4 cameras.
2. Click the day bar. Every camera plays from that moment.
3. To watch them at another speed, choose **1 min**, **2 min** or **5 min** and press
   **Save and play at any speed**. The app saves those minutes of each camera, then plays them
   together at the speed you choose.

---

## 4. Health: is everything working?

There are three places to check health.

### Home

**Home** has one line at the top, for example "All 16 cameras are sending video" or
"1 of 2 recorders are not responding". Below it:

- A table of recorders with their **Status**, **Cameras** (working / total, for example
  **15/16**) and **Storage** (disk space used, with a bar).
- A list of things that need attention, such as a camera with **No video**. Click one to open
  it. If all is well it says **Nothing needs attention**.

Storage can show:

| Storage text | Meaning |
| --- | --- |
| A size and a bar, for example "1.8 TB of 2 TB" | Normal. A full disk is normal too: the recorder overwrites its oldest video. |
| **Disk problem** | The recorder reports a disk fault. Call your installer. |
| **No disk: not recording** | The recorder shows live video but records nothing. |
| **Not shared** | The recorder login used by the app may not read disk status. |

### Status & help

Click **Status & help** at the bottom of the left bar. It shows:

- One line about all recorders, for example **Everything is working**.
- Each recorder with its state.
- **Recent problems** from the last 24 hours, in plain words.
- **What the lights mean**.

The coloured lights mean:

| Light | Meaning |
| --- | --- |
| **Green** | Working normally. |
| **Amber** | Answering, but something needs attention, such as a wrong password. |
| **Red** | Not responding. Check its power and network cable. |
| **Grey** | Not checked yet, or being checked now. |

The words next to a recorder mean:

| Word | Meaning |
| --- | --- |
| **Online** / **Working** | The recorder answers. |
| **Online · no video** | The recorder answers, but its cameras send no video. |
| **Not responding** | The recorder does not answer. The app checks again every 15 seconds. |
| **Wrong password** | The recorder refused the login. The app stops checking so the recorder does not lock the account. See [Common problems](#7-common-problems). |
| **Needs attention** | The recorder answered with an error. |
| **Not checked** / **Checking** | Not checked yet, or being checked now. |

On the wall, each tile also has a label: **Live**, **Offline** (the camera sends no picture),
**Not responding** (the recorder does not answer) or **Paused**.

### Health and settings (one recorder)

For the full picture of one recorder:

1. Click **⋯** next to the recorder (on Live, or on the **Settings** page).
2. Choose **Health and settings**.

The window reads the recorder and shows, without changing anything:

- **Recorder health**: which cameras are recording and online, the disks with their state, size
  and free space, and facts about the recorder. What you see depends on the brand (see
  [section 6](#6-what-each-brand-supports)).
- **Recorder settings**: record schedules, users (names and levels only, never passwords) and
  network.
- **Camera settings**: choose a camera to see its video quality, motion detection, picture
  settings and the text shown on its picture.

If a part says "Not available on this recorder", the recorder does not offer it.

---

## 5. Changing recorder settings (with backup and undo)

You can change some recorder and camera settings from the app. Every change is careful:

- **Before** a change, the app saves a copy of the setting's current state on the server.
- **After** the change, the app reads the setting back from the recorder. If the recorder did not
  keep the new value, the app puts the old one back and tells you.
- **Undo** is offered after each change.

### Changing a setting

1. Click **⋯** next to the recorder, then **Health and settings**.
2. Scroll to **Change settings** (for the recorder) or, under **Camera settings**, choose a
   camera and scroll to **Change this camera**.
3. Each setting shows its name, a box to change it, and its current value.
4. Change the value and press **Apply**.
5. Wait for the message under the setting. It tells you whether the change worked.
6. To go back, press **Undo**. Undo puts the old value back in the same careful way. Undo is not
   possible if someone changed that setting again in the meantime.

Change one setting at a time.

### What can be changed

| Setting | Hikvision | CP Plus |
| --- | --- | --- |
| Recorder name | Yes | Yes |
| Overwrite the oldest recordings when the disk is full | – | Yes |
| Disk sleep | – | Yes |
| E-mail alerts on or off | – | Yes |
| Auto Connect on/off, server address and port \* | – | Yes |
| Recorder port (TCP) \* | – | Yes |
| IP address \*, Default gateway \* | Yes | Yes |
| Addressing (Fixed or DHCP) \* | Yes | Yes ("Get the address by DHCP") |
| **Per camera:** Brightness, Contrast, Saturation | Yes | Yes |
| Motion detection on or off | Yes | Yes |
| Camera name on the picture, Date and time on the picture | Yes | Yes |
| Camera name | – | Yes |
| Day/night (Colour, Automatic, Black and white) | – | Yes |
| Main and sub stream frame rate and bit rate | – | Yes |
| Recording (By schedule, Always, Off) and Pre-record | – | Yes |

\* These settings **change how the recorder is reached**. They are marked with a badge.

**CP Plus:** changing CP Plus settings is switched off on a standard install. The window then
says "Changing CP Plus settings is switched off". Ask your administrator if you need it.

### Settings that change how the recorder is reached

IP address, gateway, DHCP, ports and Auto Connect are risky. A wrong value can cut the recorder
off from the app, and someone may have to fix it at the recorder itself.

- The app asks you to confirm first. Press **Change anyway** only if you are sure.
- After such a change the recorder usually drops off and comes back within a minute. The page
  shows "reconnecting" meanwhile.
- If it has not come back after 2 minutes, the page says so plainly. Then the recorder needs to be
  checked on site.

### Backups of all settings

At the end of **Change settings** is **Backups of all settings**.

1. Press **Back up all settings**. The app reads every setting it can change, for the recorder
   and each camera, and keeps a copy on the server.
2. The backup is listed with its date and time.
3. To go back to a backup, press **Restore…** next to it and confirm.
   - First the app backs up the current settings, so you can go back again.
   - Only settings that differ from the backup are written.
   - Network settings are written last, and only after a second confirmation.
   - The page tells you how many parts were restored, and which ones did not work.

Backups are kept on the server, not on your computer. A backup is only used for the same
recorder: the app checks the recorder's serial number and refuses to restore onto a different
one. When a recorder is removed from the app, its backups are deleted.

### Safety notes

- **Take a backup first** (**Back up all settings**) before you change anything.
- Change one setting at a time and check the message after each one.
- Be very careful with settings marked **Changes how the recorder is reached**, above all for a
  recorder at another site.
- The **⋯ › Settings** window (recorder name and automatic clock) is older and simpler. It does
  **not** take a backup and has no Undo. Prefer **Change settings**.

---

## 6. What each brand supports

"Direct" means the recorder is on your network (or reached over a VPN). "At another site" means
the recorder connects to the server by itself over the internet (Hikvision calls this ISUP, CP
Plus calls it Auto Connect).

| Feature | Hikvision (Prama, HiLook) | CP Plus (Dahua) |
| --- | --- | --- |
| Live video | Yes, direct and at another site | Yes, direct and at another site |
| Layouts, full screen, pause, zoom into the picture | Yes | Yes |
| Live sound | Yes, on cameras that send sound. At another site only if the server is set up for it. | Yes, on cameras whose sound is turned on in the recorder |
| Move and zoom the camera itself | Yes, on cameras that can move \* | Not yet |
| Record a clip from Live, save a picture | Yes | Yes |
| Search recordings and day bar | Yes | Yes \*\* |
| Calendar of days with recordings | Yes | Yes \*\* |
| Play recordings | Yes | Yes \*\* \*\*\* |
| Playback speed while playing | 1/8× to 8× (normal speed only when added in the desktop app on your own network) | 1/8× to 8× |
| Other angles under a recording | Yes | Yes |
| Save part of a recording as MP4 | Yes | Yes \*\* \*\*\* |
| Several cameras together | Yes | Yes \*\* \*\*\* |
| Events list, click an event to play it | Yes | Yes \*\* \*\*\* (events that name a camera) |
| Events and bookmarks as marks on the day bar | Yes | Yes \*\* |
| Bookmarks with notes, copy a link to a moment | Yes | Yes \*\* |
| Evidence packs (video, certificate, fingerprints) | Yes | Yes \*\* \*\*\* |
| Health window | Recording per camera, disks, CPU, memory, temperature (where the recorder gives them), record schedules, users, network | Cameras, disks, name, model, firmware and clock, last day's temperature, disk and restart log, record plan, storage, user groups, network, remote access |
| Change settings with backup and undo | Yes (fewer settings, see section 5) \* | Yes, when the administrator turns it on \*\*\* |
| Two-way talk and live alerts | Only at another site, and only if the administrator turns them on | No |

\* New and not yet tried on every model. Take a backup before changing settings.

\*\* Only when the recorder is added as **CP Plus (recorder protocol)** or **At another site**.
A CP Plus added with **Dahua or CP Plus (web login)** shows live video, but not recordings.

\*\*\* Switched on by the administrator on the server. If it is off, the page says
"Playing recordings from this recorder isn't available yet."

---

## 7. Common problems

### A camera says "Offline" or "Camera offline"

The recorder gets no picture from that camera.

1. Check that the camera has power. Many cameras get power through their network cable.
2. Check the cable between the camera and the recorder (or the network switch).
3. Look at the recorder's own screen, if it has one. If the camera is black there too, the
   problem is the camera or its cable, not the app.
4. When the camera is back, press **Reload**.

### A recorder says "Not responding"

The app cannot reach the recorder.

1. Check that the recorder is switched on.
2. Check its network cable and the internet at that site.
3. For a recorder at another site: the site's internet must be working, because the recorder
   connects to the server by itself.
4. For a CP Plus recorder at another site: click it and look under **Certificate**. If it says
   **Waiting for your approval**, approve it (see "Adding a recorder" in the administrator section).
5. Wait a minute. The app checks again every 15 seconds, and the picture comes back by itself.

### A recorder says "Wrong password"

The recorder refused the login the app uses.

1. Do **not** keep trying. Several wrong passwords in a row can lock the recorder's user for about
   30 minutes.
2. Ask your administrator to correct the password with **⋯ › Edit recorder…**.

### "Nothing was recorded on this day"

1. Check the **calendar**: days without a dot have no recordings for that camera.
2. Check that you chose the right **camera** and **day**.
3. Check the recorder's disk under **Home › Storage**, or in **Health and settings**. "No disk:
   not recording" or **Disk problem** means the recorder could not record.
4. Check the record schedule under **Health and settings**. The camera may record only on motion,
   or not at all.
5. Old video is overwritten when the disk is full. A recorder keeps only as many days as its disk
   can hold.

### The video stops or stays black

1. **On Live**, press **Reload**. A tile that says "The recorder is slow to send this camera"
   needs the same.
2. If you switched to another tab for more than 30 seconds, live video stopped on purpose. Come
   back to the tab and it starts again.
3. Choose **Standard** quality. It needs much less internet. This helps most when a site has slow
   internet.
4. If **High** quality stays black but **Standard** works, your browser may not play that video
   format. Use Chrome, Edge or Brave.
5. Show fewer cameras at once (a smaller layout), or **Pause** the ones you do not need.
6. **In Recordings**, "The recording stopped here" means that part of the recording ended. Click
   the day bar to play another moment.
7. "The recorder is slow to send this recording. Still trying…" means the recorder or its
   internet is busy. Wait a little, or try again later.

### "This recorder is already sending … videos, its most at once"

A CP Plus recorder can send only a limited number of videos at the same time. Close or pause a
camera, then try again.

### "Recordings for this recorder aren't available yet"

This recorder was added in a way that does not support recordings (see the notes under the table
in [section 6](#6-what-each-brand-supports)). Ask your administrator.

### "Saved videos already use … Delete some first"

The space for saved videos is full. Download the ones you need, then **Delete** old ones.

### The browser keeps asking for the password

The user name or password is wrong, or it was changed. Ask your administrator for the current
password. Close every browser window and try again.

---

## 8. For the administrator

This part is for the person who sets up and looks after the app.

### Adding a recorder

Before you start, create a **separate user on the recorder** for this app, with permission to
view live video and play back recordings. Do not use the phone-app or cloud account; use a login
of the recorder itself.

Click **Add** on the Live page (or **Add recorder or camera** on the **Settings** page). The
window has two steps.

**A recorder on the same network (or over a VPN)**

1. Choose **On this network**.
2. Type its **Address**, for example `192.168.x.x`.
3. Type the recorder's **User name** and **Password**.
4. Under **Advanced** you can choose the **Brand** and ports. **Detect automatically** works
   for most recorders. For a CP Plus whose web login is blocked, choose
   **CP Plus (recorder protocol)**; it is also the choice that gives CP Plus recordings.
5. Press **Find it**, then give the recorder a **Name**, for example "Shop front", and press
   **Save recorder**.

**A CP Plus recorder at another site (Auto Connect)**

The recorder connects to your server by itself, so it works even if the site has no fixed
internet address.

1. In the app: **Add** › **At another site** › **CP Plus or Dahua**.
2. Choose a **Recorder ID**, for example `your-recorder-id`. Letters, numbers, `-` and `_`.
3. Type the recorder's **User name** and **Password**.
4. Press **Continue**, give it a name and press **Save recorder**. Save it in the app **before**
   you set up the recorder.
5. On the recorder (its own web page or screen), open the network settings and find
   **Auto Connect** (some models say "platform access"). Set:
   - Enable: on;
   - Server address: `your-server-address` (the server's public address);
   - Port: **7000**;
   - Device ID / Registration ID: the same Recorder ID as in the app.
6. Save. Within a minute the recorder dials in to the app.
7. **Approve the recorder.** The first time, the app does not trust it yet and sends it no
   password. Click the recorder in the app. Under **Certificate** it says **Waiting for your
   approval** and shows where the call came **From** (an internet address) and a long
   **Fingerprint**.
   - Check that the **From** address is the internet address of the site where the recorder is.
     If your installer can read the recorder's certificate fingerprint, compare that too.
   - Press **Approve**. The recorder signs in the next time it dials, usually within a minute,
     and its cameras appear.
   - If it lists more than one certificate, someone else may be using the same Recorder ID.
     Approve only the one you are sure of, and ask your installer if in doubt.

If the recorder is later replaced or reset, it gets a new certificate and the app refuses it.
Click the recorder, press **Forget certificate…** under **Certificate**, and approve the new one
the same way.

**A Hikvision recorder at another site (ISUP)**

A Hikvision recorder at another site uses a **key** instead of a user name and password.

1. In the app: **Add** › **At another site** › **Hikvision, Prama or HiLook**.
2. Choose a **Recorder ID**, for example `your-recorder-id`.
3. Type an **ISUP key** (8 to 32 characters, no spaces; some recorders take 12 at most), or press **Make a key**. Write it down
   for the next step. Treat it like a password.
4. Press **Continue**, give it a name and press **Save recorder**.
5. On the recorder: **Configuration › Network › Advanced › Platform Access**. Set:
   - Mode: **ISUP**, version **5.0**, tick **Enable**;
   - Server address: `your-server-address`;
   - Port: **7660**;
   - Device ID: the same Recorder ID as in the app;
   - ISUP key (some models say "encryption key"): the same key as in the app.
6. Save. The recorder may restart. Within a minute its Platform Access page shows **Online** and
   the app shows its cameras.

Note: on many Hikvision models, turning on ISUP turns off Hik-Connect (the Hikvision phone app)
for that recorder. Only one of the two works at a time.

The add window also shows these steps, with your server's real address and port filled in.

**Ports on the server.** The server must accept these connections from the internet:

| Port | For |
| --- | --- |
| 443 (and 80, which only forwards to 443) | The app in the browser |
| 7000 (TCP) | CP Plus Auto Connect |
| 7660 (TCP and UDP), 7661 (TCP), 7662 (TCP) | Hikvision ISUP: connection, live video and recordings |

**Changing a recorder later.** Use **⋯ › Edit recorder…**. Leave the password (or ISUP key) empty
to keep the saved one. **⋯ › Remove…** deletes the recorder from the app (not from the site). It
also deletes that recorder's settings backups.

### The one admin login

Today the app has **one login** for everyone. There are no separate users or roles yet. The login
is checked by the web server in front of the app (the browser's **Sign in** box), not by the app
itself. Anyone with the login can see every camera and recording, and can change recorder
settings where that is switched on. Give it only to people who need it.

### Changing the login password

The password is changed on the server, not in the app. At a high level:

1. Sign in to the server with your server account.
2. Make a protected copy ("hash") of the new password with the web server's own tool (for Caddy,
   its `hash-password` command).
3. Replace the old hash in the web server's login file with the new one. Keep the user name the
   same, or change it there too.
4. Restart the web server so it reads the file again.
5. Open the app in a fresh browser window and sign in with the new password.
6. Give the new password to everyone who needs it. Browsers that saved the old one will ask
   again.

Change the password when someone who knew it leaves, and whenever you think it may be known to
others.

### Keeping recorder passwords safe

- The app keeps each recorder's password, and each Hikvision ISUP key, on the server only. They
  are never sent to the browser and never shown in the app.
- Use a **separate recorder user** for this app, not the recorder's main admin account. If the
  user is ever leaked, you can change or remove it on the recorder without touching anything
  else.
- Give that user only the permissions it needs.
- Never send recorder passwords or ISUP keys by e-mail or chat in plain text.
- Settings backups on the server can include e-mail or other passwords that the recorder stores.
  They are deleted when the recorder is removed from the app.

### Backups

There are two kinds of backup.

1. **Recorder settings** (inside the app): **⋯ › Health and settings › Back up all settings**,
   per recorder. Take one before changing settings. See [section 5](#5-changing-recorder-settings-with-backup-and-undo).
2. **The app's own data** (on the server): the list of recorders with their passwords and keys,
   the saved views, and the settings backups. Copy the app's data folder off the server
   regularly, and after adding or changing recorders. Also keep a copy of the server's setup
   folder and the web server's login file.
   - These backups hold passwords. Keep them in a place only you can open.
   - Saved videos are large and are usually left out of this backup. Download the ones you need
     to keep.

Recordings themselves stay on the recorders' disks. The app does not copy them.

---

## 9. Wall tours, pop-outs and instant replay

**Wall tours** move the wall through your saved views by itself, for example on a screen in the
security room.

1. Open the **View** menu and choose **New tour or change one…**.
2. Give it a name, choose how long each screen stays (10 seconds to 2 minutes) and add the views or
   recorders in the order you want.
3. Tick **Skip cameras that are offline** if you don't want empty tiles.
4. Start it from the **View** menu. A bar lets you go back, pause, go forward, go full screen or stop.
   The tour waits while you move the mouse over the wall. **Stop** puts the wall back as it was.
5. **Copy** gives a link that opens the tour full screen, handy for a wall screen.

**Pop-outs** put a camera, or a whole view, in its own window, for a second screen.

- Press the window button on a tile, or choose **Pop out this view** in the **View** menu.
- While a camera is in another window, its tile says **Showing in another window**. Press
  **Bring back** to return it. Closing the window also brings it back.
- **Remember these windows** saves where your windows sit; **Open my remembered windows** opens
  them again. **Use my other screens…** asks your browser for permission to use another monitor.

**Instant replay** shows the last moments of a live camera again.

1. Press **Replay** on a live tile and choose **the last 30 seconds** or **the last 60 seconds**.
2. **Again** plays it once more. **Back to live** returns to live straight away.

If the tile has only just started, the replay comes from the recorder instead, which takes a few
seconds longer.

---

## 10. Coming soon

- **Low-latency mode:** live video with less delay. Your administrator turns it on for the server.
