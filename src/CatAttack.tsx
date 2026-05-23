import { useEffect, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";

const CAT_VIDEO_DB = "cat-timer-assets";
const CAT_VIDEO_STORE = "videos";
const CAT_VIDEO_KEY = "cat-attack-video";
const CAT_AUDIO_KEY = "cat-attack-audio";
const CAT_REST_ENDS_AT_KEY = "catRestEndsAt";
const CAT_REST_STARTED_AT_KEY = "catRestStartedAt";
const CAT_FORCE_STOP_SIGNAL_KEY = "catForceStopSignal";

function openAssetDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = window.indexedDB.open(CAT_VIDEO_DB, 1);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(CAT_VIDEO_STORE)) {
        db.createObjectStore(CAT_VIDEO_STORE);
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("Could not open IndexedDB."));
  });
}

function loadAsset(key: string): Promise<Blob | null> {
  return openAssetDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const transaction = db.transaction(CAT_VIDEO_STORE, "readonly");
        const store = transaction.objectStore(CAT_VIDEO_STORE);
        const request = store.get(key);

        request.onsuccess = () => {
          db.close();
          resolve((request.result as Blob | undefined) ?? null);
        };

        request.onerror = () => {
          db.close();
          reject(request.error ?? new Error("Could not load the saved video."));
        };
      }),
  );
}

function loadCatVideo(): Promise<Blob | null> {
  return loadAsset(CAT_VIDEO_KEY);
}

function loadCatAudio(): Promise<Blob | null> {
  return loadAsset(CAT_AUDIO_KEY);
}

export default function CatAttack() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const frameRef = useRef<number | null>(null);
  const [status, setStatus] = useState("");
  const [restTimeLeft, setRestTimeLeft] = useState<number | null>(null);

  const formatTime = (sec: number | null) => {
    if (sec === null) {
      return "00:00:00";
    }

    const totalSeconds = Math.max(0, Math.floor(sec));
    const hours = Math.floor(totalSeconds / 3600);
    const mins = Math.floor((totalSeconds % 3600) / 60);
    const remainingSecs = totalSeconds % 60;

    return `${hours.toString().padStart(2, "0")}:${mins
      .toString()
      .padStart(2, "0")}:${remainingSecs.toString().padStart(2, "0")}`;
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    const previousTitle = document.title;
    const video = document.createElement("video");
    const audio = document.createElement("audio");

    if (!canvas) {
      return;
    }

    const sourceCanvas = document.createElement("canvas");
    const sourceContext = sourceCanvas.getContext("2d", { willReadFrequently: true });
    const displayContext = canvas.getContext("2d");

    if (!sourceContext || !displayContext) {
      setStatus("Canvas rendering is not available in this window.");
      return;
    }

    let videoObjectUrl: string | null = null;
    let audioObjectUrl: string | null = null;
    let playbackWatchdog: number | null = null;
    let hasRequestedClose = false;
    const shouldMute = localStorage.getItem("catVideoMuted") !== "false";
    const restStartedAt = Number(localStorage.getItem(CAT_REST_STARTED_AT_KEY) ?? "0");
    const restEndsAt = Number(localStorage.getItem(CAT_REST_ENDS_AT_KEY) ?? "0");

    document.title = "";
    document.documentElement.style.backgroundColor = "transparent";
    document.body.style.backgroundColor = "transparent";

    video.controls = false;
    video.disablePictureInPicture = true;
    video.disableRemotePlayback = true;
    video.playsInline = true;
    video.setAttribute("playsinline", "true");
    video.setAttribute("webkit-playsinline", "true");
    video.setAttribute(
      "controlsList",
      "nodownload nofullscreen noplaybackrate noremoteplayback",
    );

    audio.controls = false;
    audio.disableRemotePlayback = true;
    audio.setAttribute("controlsList", "nodownload noplaybackrate noremoteplayback");

    void getCurrentWebview().setBackgroundColor([0, 0, 0, 0]).catch((error) => {
      console.error("Could not set transparent webview background:", error);
    });
    void getCurrentWebviewWindow()
      .setBackgroundColor([0, 0, 0, 0])
      .catch((error) => {
        console.error("Could not set transparent window background:", error);
      });

    const stopLoop = () => {
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
    };

    const resizeDisplayCanvas = () => {
      const viewportWidth = Math.max(window.innerWidth, 1);
      const viewportHeight = Math.max(window.innerHeight, 1);
      const devicePixelRatio = Math.max(window.devicePixelRatio || 1, 1);

      canvas.width = Math.round(viewportWidth * devicePixelRatio);
      canvas.height = Math.round(viewportHeight * devicePixelRatio);
    };

    const removeGreenScreen = (data: Uint8ClampedArray) => {
      for (let i = 0; i < data.length; i += 4) {
        const red = data[i];
        const green = data[i + 1];
        const blue = data[i + 2];

        const maxOther = Math.max(red, blue);
        const greenDelta = green - maxOther;
        const hardGreen = green > 105 && greenDelta > 35;
        const softGreen = green > 80 && greenDelta > 18;

        if (hardGreen) {
          data[i + 3] = 0;
          continue;
        }

        if (softGreen) {
          const fade = Math.min(1, (greenDelta - 18) / 32);
          data[i + 3] = Math.max(0, Math.round(255 * (1 - fade)));

          // Reduce green spill on edge pixels instead of leaving a neon outline.
          data[i + 1] = Math.max(0, Math.round(green - greenDelta * 0.65));
        }
      }
    };

    const findVisibleBounds = (data: Uint8ClampedArray, width: number, height: number) => {
      let minX = width;
      let minY = height;
      let maxX = -1;
      let maxY = -1;

      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const alpha = data[(y * width + x) * 4 + 3];
          if (alpha > 16) {
            minX = Math.min(minX, x);
            minY = Math.min(minY, y);
            maxX = Math.max(maxX, x);
            maxY = Math.max(maxY, y);
          }
        }
      }

      if (maxX < minX || maxY < minY) {
        return null;
      }

      return {
        x: minX,
        y: minY,
        width: maxX - minX + 1,
        height: maxY - minY + 1,
      };
    };

    const drawFrame = () => {
      if (video.paused || video.ended || video.videoWidth === 0 || video.videoHeight === 0) {
        return;
      }

      const viewportWidth = Math.max(window.innerWidth, 1);
      const viewportHeight = Math.max(window.innerHeight, 1);
      const devicePixelRatio = Math.max(window.devicePixelRatio || 1, 1);

      sourceContext.clearRect(0, 0, sourceCanvas.width, sourceCanvas.height);
      sourceContext.drawImage(video, 0, 0, sourceCanvas.width, sourceCanvas.height);

      const frame = sourceContext.getImageData(
        0,
        0,
        sourceCanvas.width,
        sourceCanvas.height,
      );
      removeGreenScreen(frame.data);
      sourceContext.putImageData(frame, 0, 0);

      const bounds = findVisibleBounds(frame.data, sourceCanvas.width, sourceCanvas.height);
      const crop = bounds ?? {
        x: 0,
        y: 0,
        width: sourceCanvas.width,
        height: sourceCanvas.height,
      };

      const maxDrawWidth = viewportWidth * 0.78;
      const maxDrawHeight = viewportHeight * 0.78;
      const scale = Math.min(maxDrawWidth / crop.width, maxDrawHeight / crop.height);
      const drawWidth = crop.width * scale;
      const drawHeight = crop.height * scale;
      const drawX = (viewportWidth - drawWidth) / 2;
      const drawY = (viewportHeight - drawHeight) / 2;

      displayContext.setTransform(1, 0, 0, 1, 0, 0);
      displayContext.clearRect(0, 0, canvas.width, canvas.height);
      displayContext.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
      displayContext.drawImage(
        sourceCanvas,
        crop.x,
        crop.y,
        crop.width,
        crop.height,
        drawX,
        drawY,
        drawWidth,
        drawHeight,
      );
    };

    const renderLoop = () => {
      drawFrame();
      frameRef.current = requestAnimationFrame(renderLoop);
    };

    const isRestPeriodActive = () => !restEndsAt || Date.now() < restEndsAt;

    const getRestElapsedSeconds = () => {
      if (!restStartedAt) {
        return 0;
      }

      return Math.max(0, (Date.now() - restStartedAt) / 1000);
    };

    const getLoopedPosition = (duration: number) => {
      if (!Number.isFinite(duration) || duration <= 0) {
        return 0;
      }

      const restElapsedSeconds = getRestElapsedSeconds();
      const loopedPosition = restElapsedSeconds % duration;

      return loopedPosition >= duration ? 0 : loopedPosition;
    };

    const waitForMetadata = (
      media: HTMLMediaElement,
      errorMessage: string,
    ) =>
      new Promise<void>((resolve, reject) => {
        if (media.readyState >= 1) {
          resolve();
          return;
        }

        const handleLoadedMetadata = () => {
          cleanup();
          resolve();
        };

        const handleError = () => {
          cleanup();
          reject(new Error(errorMessage));
        };

        const cleanup = () => {
          media.removeEventListener("loadedmetadata", handleLoadedMetadata);
          media.removeEventListener("error", handleError);
        };

        media.addEventListener("loadedmetadata", handleLoadedMetadata);
        media.addEventListener("error", handleError);
      });

    const syncMediaPositions = () => {
      if (Number.isFinite(video.duration) && video.duration > 0) {
        video.currentTime = getLoopedPosition(video.duration);
      }

      if (shouldMute && audio.src && Number.isFinite(audio.duration) && audio.duration > 0) {
        audio.currentTime = getLoopedPosition(audio.duration);
      }
    };

    const closeWhenRestEnds = async () => {
      if (hasRequestedClose) {
        return;
      }

      hasRequestedClose = true;
      try {
        await getCurrentWebviewWindow().close();
      } catch (error) {
        console.error("Could not close cat window at rest end:", error);
      }
    };

    const ensurePlayback = async () => {
      if (!isRestPeriodActive()) {
        return;
      }

      try {
        if (shouldMute && audio.src) {
          if (audio.ended) {
            audio.currentTime = 0;
          }

          if (audio.paused) {
            await audio.play();
          }
        }

        if (video.ended) {
          video.currentTime = 0;
        }

        if (video.paused) {
          await video.play();
        }
      } catch (error) {
        console.error("Could not keep media playing:", error);
      }
    };

    const startPlayback = async () => {
      try {
        if (shouldMute && audio.src) {
          await audio.play();
        }

        await video.play();
        setStatus("");
        stopLoop();
        renderLoop();
      } catch (error) {
        console.error("Autoplay failed:", error);
        setStatus(
          shouldMute
            ? "Autoplay failed. Click anywhere to start the cat attack."
            : "Autoplay with sound failed. Click to start, or enable mute in the timer.",
        );
      }
    };

    const boot = async () => {
      try {
        const [videoBlob, audioBlob] = await Promise.all([
          loadCatVideo(),
          loadCatAudio(),
        ]);

        if (!videoBlob) {
          setStatus("No cat video found. Upload one from the main timer screen.");
          return;
        }

        const hasCustomAudio = shouldMute && Boolean(audioBlob);

        videoObjectUrl = URL.createObjectURL(videoBlob);
        video.src = videoObjectUrl;
        video.loop = true;
        video.muted = shouldMute;
        video.autoplay = true;
        video.preload = "auto";

        if (hasCustomAudio && audioBlob) {
          audioObjectUrl = URL.createObjectURL(audioBlob);
          audio.src = audioObjectUrl;
          audio.loop = true;
          audio.autoplay = true;
          audio.preload = "auto";
        } else {
          audio.removeAttribute("src");
          audio.load();
        }

        await Promise.all([
          waitForMetadata(video, "The saved video could not be played in the cat window."),
          hasCustomAudio && audio.src
            ? waitForMetadata(audio, "The saved audio could not be played in the cat window.")
            : Promise.resolve(),
        ]);

        sourceCanvas.width = video.videoWidth || 1280;
        sourceCanvas.height = video.videoHeight || 720;
        syncMediaPositions();
        resizeDisplayCanvas();
        void startPlayback();

        video.onerror = () => {
          setStatus("The saved video could not be played in the cat window.");
        };
      } catch (error) {
        console.error(error);
        setStatus("Could not load the cat attack video.");
      }
    };

    void boot();
    resizeDisplayCanvas();

    const handleClick = () => {
      void startPlayback();
    };

    const handleResize = () => {
      resizeDisplayCanvas();
      drawFrame();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey && event.altKey && event.key.toLowerCase() === "d") {
        event.preventDefault();
        localStorage.setItem(CAT_FORCE_STOP_SIGNAL_KEY, String(Date.now()));
        void closeWhenRestEnds();
        return;
      }

      if (event.key === "Tab") {
        event.preventDefault();
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
      }
    };

    const syncRestCountdown = () => {
      if (!restEndsAt) {
        setRestTimeLeft(null);
        return;
      }

      const remainingSeconds = Math.max(
        0,
        Math.ceil((restEndsAt - Date.now()) / 1000),
      );
      setRestTimeLeft(remainingSeconds);

      if (remainingSeconds <= 0) {
        void closeWhenRestEnds();
      }
    };

    syncRestCountdown();
    const restInterval = window.setInterval(syncRestCountdown, 1000);
    playbackWatchdog = window.setInterval(() => {
      void ensurePlayback();
    }, 750);

    const handleVideoPause = () => {
      void ensurePlayback();
    };

    const handleAudioPause = () => {
      void ensurePlayback();
    };

    video.addEventListener("pause", handleVideoPause);
    video.addEventListener("stalled", handleVideoPause);
    video.addEventListener("suspend", handleVideoPause);
    audio.addEventListener("pause", handleAudioPause);
    audio.addEventListener("stalled", handleAudioPause);
    audio.addEventListener("suspend", handleAudioPause);

    window.addEventListener("click", handleClick);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("resize", handleResize);

    return () => {
      window.clearInterval(restInterval);
      if (playbackWatchdog !== null) {
        window.clearInterval(playbackWatchdog);
      }
      document.title = previousTitle;
      window.removeEventListener("click", handleClick);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("resize", handleResize);
      video.removeEventListener("pause", handleVideoPause);
      video.removeEventListener("stalled", handleVideoPause);
      video.removeEventListener("suspend", handleVideoPause);
      audio.removeEventListener("pause", handleAudioPause);
      audio.removeEventListener("stalled", handleAudioPause);
      audio.removeEventListener("suspend", handleAudioPause);
      stopLoop();
      audio.pause();
      video.pause();
      if (audioObjectUrl) {
        URL.revokeObjectURL(audioObjectUrl);
      }
      if (videoObjectUrl) {
        URL.revokeObjectURL(videoObjectUrl);
      }
    };
  }, []);

  return (
    <div className="cat-attack-screen">
      <canvas ref={canvasRef} className="cat-attack-canvas" />
      {restTimeLeft !== null && (
        <div className="cat-attack-counter">
          <span className="cat-attack-counter-label">Rest Time Left</span>
          <strong className="cat-attack-counter-value">
            {formatTime(restTimeLeft)}
          </strong>
        </div>
      )}
      {status && <div className="cat-attack-status">{status}</div>}
    </div>
  );
}
