# Syncit

Measure how early or late a home theater's audio reaches your seat. The app runs entirely in the browser. It keeps up to 20 measurement results in local storage. Video and audio stay on the device.

## Appearance

Syncit starts in **Dark** mode. Tap the half-circle beside **History** to choose **Light**, **Dark** or **Use device setting**. Syncit remembers your last choice in this browser. You can switch during Live without restarting capture.

## Versioning

Update the version beside Syncit in `index.html` once per requested change. Increment the minor number by one, for example `v0.1` → `v0.2` and `v0.9` → `v0.10`. Only change the major number when explicitly requested.

## Run locally

`serve.py` picks up new browser modules directly under `src/` on each request. Refresh the browser after adding a module. Keep private files and test fixtures outside this public module directory.

Use Python 3.10 or later. No packages or build step are required.

```sh
python serve.py
```

Open [the local app](http://127.0.0.1:8000/) on this computer. Use a web server because the app loads JavaScript modules. Stop it with Ctrl+C.

## Use on iPhone

Serve `index.html`, `assets/` and `src/` together on an HTTPS static host, with JavaScript MIME types for `.mjs` and byte range support for MP4. Open the site in Safari. [Direct camera access requires a secure context](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia).

For a local test on trusted Wi-Fi, run `python serve.py --bind 0.0.0.0` and open `http://<computer-LAN-IP>:8000/` on the phone. This exposes the app files on the local network. Over plain HTTP the app uses the device's camera picker or **Import video**. For a live preview, use HTTPS. The server accepts `--cert cert.pem --key key.pem` if you have a certificate for the host trusted by your iPhone.

## Measure sync

1. **Calibrate Live first.** Clear the **Calibration offset**, set the tone to **Any** and choose **6** or **10** matches under **Auto stop**. Frame the point of contact in **Detection Area**. Tap **Start live**, then repeatedly snap a clapperboard shut or tap a light-coloured object on a dark surface until capture stops. Use the summary **Average** as your **Calibration offset**.
2. Open the [YouTube test playlist](https://www.youtube.com/playlist?list=PLIxHBGKz85oY) and play a video with repeating flashes and tones through your TV and speakers.
3. Select the matching tone frequency in Syncit or choose **Any** if unsure. From your seat, frame the flashing part of the TV in **Detection Area** and measure in the mode you calibrated.
4. If audio is early, increase audio delay. If it is late, reduce audio delay, bypass sound processing or increase video delay. Measure again to confirm.

### Detection Area

Tap **Detection Area** and drag the purple box over the flash inside the teal preview. Width and height are percentages of the preview. Choose **Default** for the central 40% by 30%, or **Full preview** to sample the entire preview. Tap **Apply changes** to save.

Select **16:9 Preview** to drag the teal frame. Zoom in for more room to pan. The purple box moves or shrinks as needed to stay inside the preview. **Center** keeps the zoom and recenters the preview. **Follow detection** frames the current detection area. Preview adjustments leave recorded footage unchanged.

The standby and Live viewers use a 16:9 frame. During Live, **Detection Area** shows a snapshot of the full source frame. Applying an area restarts the delay estimate and keeps the session totals.

### Calibration offset

Clear the offset before calibrating. For **Live**, use the **Average** reported after **Auto stop** at 6 or 10 matches. For **Video**, measure a known synchronized event in a recording. Enter the delay in milliseconds without the sign, choose **Early** for negative values or **Late** for positive values, then tap **Save offset**. For example, an average of +30 ms means you enter 30 and choose **Late**. A subsequent reading of 45 ms late becomes 15 ms late.

Each mode saves its own offset on this device. The correction applies to displayed delays, adjustment advice and new History entries. Live and summary graphs shift the microphone trace and tone markers left for a Late offset or right for an Early offset. Flash timing stays fixed. Changing the offset leaves previous results unchanged.

### Sensitivity

Tap **Sensitivity** during Live or the sliders icon next to the frequency before starting a test. Raise **Flash** for dim flashes or **Tone** for quiet beeps. Lower the corresponding slider if extra detections appear. Both start at 50%.

Use **Min level** under the Live graph to move the dashed orange line above the room noise and below the tone peaks. Moving right raises the minimum microphone level from −80 toward 0 dBFS. The default is −50 dBFS. All three settings are saved for Live and Video. **Restore defaults** keeps your counts.

### Live

Open the app on your phone. **Live** and **Any** frequency are selected by default. Tap **Start live** and allow the microphone and camera. Keep the page visible. The app compares screen brightness and microphone levels continuously without saving a video. A preliminary estimate appears after one pair. Capture at least three pairs to save a measurement.

You can switch tone frequencies during Live. The graph and delay estimate start fresh for the new frequency. Session counts continue until you tap **Reset**.

Before starting Live, choose **6** or **10** under **Auto stop** to end capture after that many matched pairs. **Manual** is the default. **Reset** starts the count over. **Cancel** discards the run.

**Stop live** and **Auto stop** open the same **Test Result** screen. It shows the average delay, matched pairs, minimum, maximum and calibration offset. The suggested adjustment uses the corrected average. At 30 fps, frames are about 33 ms apart, so small differences are hard to resolve. Aim for zero and favour slightly late audio over early audio.

Open **Match details** to see each pair’s graph and delay. Each graph uses the flash as zero. Positive values mean the tone arrived late and negative values mean it arrived early. The average excludes matches farther from the median than the larger of 20 ms or three median absolute deviations. These matches are labeled **Outlier** and still count toward the minimum and maximum. Graphs are available until you close the result.

The preview shows the observed frame rate below the timer. A purple **Flash** or pink **Tone** badge appears for about half a second after each detection. They appear independently. Use the graph dots to compare onset times, since the badges appear after confirmation.

Live and Video confirm a tone when four of five consecutive 5 ms samples pass the pitch and level checks. The marker uses the first qualifying sample. Brief clicks and loud sounds at other frequencies can move the mic line without generating a marker.

Live requests a 16:9 camera feed. The preview fills the viewfinder, cropping around your detection area if the phone supplies a portrait feed. Tap **Fit frame** to see the entire image or **Fill view** to zoom back in. Switching views leaves the selected measurement area unchanged. Rotate the phone to landscape to see the preview and graph side by side.

**Cancel** releases the camera and microphone. Starting Live again on the same page keeps your Fit or Fill choice and requests the previous camera and frame size. If the camera is unavailable, the browser can select another rear camera.

Flash, tone and match totals accumulate throughout the session until you tap **Reset**. The live estimate uses up to five recent flashes and expires if the signal stops. The final average uses the full run since the last reset. With at least three pairs, Syncit saves that average to History. Tap **Reset** after adjusting the receiver. Camera preview and microphone buffering can bias a live reading, so confirm small adjustments with Video.

The live graph shows the last four seconds, with the newest samples on the right. Purple uses the left axis for brightness in the selected detection area (0–100%). Pink uses the right axis for microphone level (−80 to 0 dBFS, relative to digital full scale). The mic line responds to all sound. The numeric readout holds the highest short-window level for half a second. Dots mark detected flashes and matching tones. A pink dot to the right of its purple partner means audio arrived late. **Reset** clears both traces.

#### Live pen calibration

Select **Live → Calibration offset → Start pen calibration**. Auto stop uses the existing 6, 10 or Manual setting. Hold the camera level and stationary. Frame the vertical path of a white pen and its contact point on a dark table inside the detection area. Aim for at least 30 measured fps. Tap straight down once per second, pausing briefly on the table. Move more slowly if the pen crosses the box in fewer than two frames.

The graph shows pen depth and microphone level. Adjust **Min level** above room noise. The saved offset and tone frequency are ignored. Stop to review the raw median or let Auto stop finish. Applying requires at least six consistent taps and changes only the Live offset. Repeat after changing camera or microphone. Browser buffering can affect the result.

#### Live diagnostics

Tap **Diagnostics** below the graph while measuring. **Video timestamp** shows whether Live uses camera capture time, preview submission time or callback time. **Unavailable** means the browser supplied insufficient data.

- Live requests the camera’s maximum advertised frame rate after opening it. If the browser rejects that rate, Syncit tries a flexible request or keeps the working stream. The supported width, height and FPS ranges are independent. Their maxima may require different camera modes.
- **Requested FPS** is the target. **Configured FPS** is the rate reported by the camera track. **Measured FPS** counts the frames Syncit samples, which can be fewer if preview delivery is slower. **Frame jitter** is the standard deviation of frame intervals. Both measurements use the last two seconds, as does the average **Capture to preview** delay.
- **Missed by app** counts gaps in the browser’s presented frame sequence. **Browser drops** counts frames the player reports dropping. These counters restart on **Reset** or when the camera reopens.
- **Audio clock** shows which Web Audio timing source is active. Reported mic latency is an estimate from the input track. Diagnostics do not change the measured A/V offset.

If the line moves without tone markers, check that the frequency matches the clip or try **Any**. If the browser supplies only silence, Syncit tries a second microphone reader. If **No mic signal** appears, check microphone permissions and the active input, then tap **Restart microphone**. This retries with the device's default audio processing and keeps the session totals. Confirm precise offsets with Video because browser audio buffering can vary.

### Video

Choose the tone frequency, then tap **Import video** and select a clip with at least three flashes. Keep the page visible during analysis.

After import, **Analysis settings** opens before analysis. Each new import starts with the entire frame selected. Below the scrubber, Syncit shows the container, codec, encoded width × height and average playback frame rate when available. The container comes from the file metadata when recognized, so it may differ from the filename extension. To narrow detection, reduce the width and height and drag the purple box over a flash. **Full frame** restores the selection. Reopening the editor during analysis keeps your adjustments for that clip. Closing the preview without starting analysis discards the pending clip.

For home theater measurements, use a recording of the actual screen and speakers. Imports are limited to four minutes of playback and 200 MB.

### Advanced import

On displays at least 800 CSS pixels wide, select **Advanced import**. Drop a video onto the viewer or use **Open clip**. The viewer and timeline use the clip's original timing before calibration. **Video** shows a filmstrip. **Audio** shows the first audio channel, scaled to its loudest peak.

- Drag the scrubber under the video to move anywhere in the clip without changing zoom. Drag on either track or the ruler for finer control. Press **Space** to play or pause, **←** or **→** to step one frame, and **Home** or **End** to jump to either end. Hold **Alt** with **←** or **→** to step one second backward or forward.
- Use **+**, **−**, the zoom slider or the mouse wheel to zoom. Drag the bar beneath the tracks to pan. **Fit** or **0** shows the entire clip. Zoom in to see individual numbered frames.
- The Source ruler switches from whole seconds to frame timecodes and then to subframes as you zoom in. Each frame spans 80 subframes, even when the frame duration changes.
- Press **A** or **B** to place a marker at the playhead, or click **Add A** or **Add B**. Press the same key again to jump back to that marker at any zoom. Drag a marker to adjust it or select **×** beside it to remove it.
- Place A on video and B on audio. **Raw** shows the signed difference between their clip timestamps. **Δ** subtracts the Video offset, even before analysis. Pen calibration uses zero offset. For a numbered pair, either marker order works. Dragging keeps the detected roles until you remove a marker or select another pair. Hold **Shift** to drag without snapping.
- Drag on the preview to draw the flash detection zone. Drag its centre to move it, draw again to resize, or choose **Full frame** to reset. Changing the zone clears previous matches.
- Choose **Analyse** to review the tone frequency, flash and tone sensitivities, and minimum audio level in dBFS. **Start analysis** measures the entire clip and remembers these settings for this clip only. **Test Result** opens automatically. Close it to inspect the timeline, then use **Results** to reopen the summary and graphs.
- Matching numbers mark flash and tone onsets at their original clip times. Click a number to seek, or zoom in to separate nearby labels. Hover for the delay with the Video calibration offset applied.

Frame stepping uses presentation timestamps, including variable-rate footage. When the browser cannot read the frame table, the editor labels frame positions as approximate and uses the reported rate or 30 fps.

#### Pen calibration (experimental)

1. Record an original 120 or 240 fps MOV or MP4 with a stationary camera facing a darker table from the side. Keep the camera level. Tap the white end of a pen straight down 8–10 times, about one second apart. Let it rest briefly after each tap.
2. Open the clip in **Advanced import**. With the full frame selected, tracking uses the central 40% of the width and 35–80% of the height. For an off-centre pen, draw a box around its descent and include some space below the contact point. Keep other bright objects outside the box.
3. Choose **Analyse → Pen calibration → Detect taps**. This requires WebCodecs support for the clip. Syncit estimates contact from vertical motion and the resting height after each tap. It rejects sideways approaches and pairs contacts with distinct audio attacks within 300 ms.
4. Select a tap to inspect it on the timeline. **Results** reopens the review. The proposed Video offset is the median raw audio delay after excluding taps more than one frame from the median. Applying requires six consistent taps and at least 75% of matches. Repeat to check consistency, especially for estimates below one frame. Motion blur and sound travel can bias the estimate.

Applying replaces the Video offset only. Pen measurements do not enter test history.

### iPhone Slo-mo

Tap **Import video**, then **Choose File** to select the original. Importing from Photos will convert the clip to 30 fps. Syncit warns on any device when an iPhone video lacks Apple camera tags. If the model is missing, Syncit uses an Apple segment identifier or an iPhone browser as a clue. Other videos can also lack these tags, so you can continue with the import.

Syncit reads frame timing automatically. A converted file can lose the original frame timestamps. Import an original with sound for accurate timing. When track timing is unavailable, the results estimate the rate from sampled frames.

Open **Video details** to inspect the file, video and audio tracks, and supported QuickTime metadata. Average video bitrate excludes audio and container overhead. Location and identifiers are collapsed by default. Metadata stays on this device.

For high frame rates Syncit decodes supported H.264 and HEVC tracks directly. When direct decoding is unavailable, it slows playback for sampling and keeps the original timestamps. This can take up to eight times the clip duration. The Video calibration offset applies to imported videos independently of Live.

For supported MOV and MP4 files with an initial AAC priming edit, Syncit checks decoded packet counts or the audio-only M4A sample length to avoid trimming the start twice. Other files use native audio decoding, with M4A and AAC packet fallbacks where available. **Test Result** lists the video and audio decoding paths so you can compare devices. All decoding runs on the device.

## Measurement and testing

The analyzer compares timestamps of bright frames with tone onsets and reports the average of matched pairs after outlier filtering. Open **Match details** to review individual delays and graphs. Actual accuracy depends on frame rate, camera and microphone synchronization, browser decoding, room acoustics and distance. The analyzer looks for delays within ±650 ms. For other repeating clips, keep delays below half the pulse interval to avoid matching the wrong flash.

### Comparing matches with an editor

**Match details** shows the flash and tone positions in the original clip before calibration or speed correction. Each frame has 80 subframes, numbered `.00` through `.79`. For example, `00:00:02:05.40` is halfway through the sixth frame that starts in the third second. The frame count resets each second using actual playback timestamps. If the frame table is unavailable, Syncit labels frame numbers estimated from sampled frames.

For variable-rate clips, an editor’s fixed-rate timeline can show different frame numbers. Use the CSV’s zero-based frame and sample columns to locate events from the start of the clip. The sample position describes the detected onset. Tone detection still uses 5 ms windows.

Run `node --test` with Node.js 22 or later. Tests cover positive and negative offsets, noise, missing pulses, inconsistent readings and track start times. Run `python -m unittest discover -s tests` to check that the preview server serves every browser module and keeps local recordings private. To check a physical phone, repeat the measurement with a known receiver delay change and verify that the reading moves by approximately the same amount.
