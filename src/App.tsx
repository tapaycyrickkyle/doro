import { useEffect, useRef, useState } from "react";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import "./App.css";

const CAT_VIDEO_DB = "cat-timer-assets";
const CAT_VIDEO_STORE = "videos";
const CAT_VIDEO_KEY = "cat-attack-video";
const CAT_AUDIO_KEY = "cat-attack-audio";
const CAT_REST_ENDS_AT_KEY = "catRestEndsAt";
const CAT_REST_STARTED_AT_KEY = "catRestStartedAt";
const CAT_FORCE_STOP_SIGNAL_KEY = "catForceStopSignal";
const CAT_FORCE_STOP_SHORTCUT = "Ctrl + Alt + D";
const MAX_VIDEO_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_AUDIO_UPLOAD_BYTES = 25 * 1024 * 1024;

type Phase = "work" | "rest";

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

function storeAsset(file: File, key: string): Promise<void> {
  return openAssetDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const transaction = db.transaction(CAT_VIDEO_STORE, "readwrite");
        const store = transaction.objectStore(CAT_VIDEO_STORE);

        transaction.oncomplete = () => {
          db.close();
          resolve();
        };

        transaction.onerror = () => {
          db.close();
          reject(
            transaction.error ??
              new Error("Could not save the uploaded video."),
          );
        };

        store.put(file, key);
      }),
  );
}

function storeCatVideo(file: File): Promise<void> {
  return storeAsset(file, CAT_VIDEO_KEY);
}

function storeCatAudio(file: File): Promise<void> {
  return storeAsset(file, CAT_AUDIO_KEY);
}

function readVideoDuration(file: File): Promise<number> {
  return new Promise((resolve, reject) => {
    const previewUrl = URL.createObjectURL(file);
    const probeVideo = document.createElement("video");

    probeVideo.preload = "metadata";
    probeVideo.onloadedmetadata = () => {
      const duration = probeVideo.duration;
      URL.revokeObjectURL(previewUrl);
      resolve(Number.isFinite(duration) ? duration : 0);
    };
    probeVideo.onerror = () => {
      URL.revokeObjectURL(previewUrl);
      reject(new Error("Could not read video duration."));
    };

    probeVideo.src = previewUrl;
  });
}

function detectLikelyGreenScreen(file: File): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const videoUrl = URL.createObjectURL(file);
    const video = document.createElement("video");
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { willReadFrequently: true });

    if (!context) {
      URL.revokeObjectURL(videoUrl);
      resolve(true);
      return;
    }

    const cleanup = () => {
      URL.revokeObjectURL(videoUrl);
      video.removeAttribute("src");
      video.load();
    };

    const sampleFrame = () => {
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const imageData = context.getImageData(
        0,
        0,
        canvas.width,
        canvas.height,
      ).data;
      let greenPixels = 0;
      let visiblePixels = 0;

      for (let index = 0; index < imageData.length; index += 4) {
        const red = imageData[index];
        const green = imageData[index + 1];
        const blue = imageData[index + 2];
        const alpha = imageData[index + 3];

        if (alpha < 32) {
          continue;
        }

        visiblePixels += 1;

        if (
          green > 70 &&
          green > red * 1.25 &&
          green > blue * 1.25 &&
          green - red > 20 &&
          green - blue > 20
        ) {
          greenPixels += 1;
        }
      }

      return visiblePixels === 0 ? 0 : greenPixels / visiblePixels;
    };

    video.preload = "auto";
    video.muted = true;
    video.playsInline = true;

    video.onloadedmetadata = () => {
      const aspectRatio =
        video.videoWidth > 0 && video.videoHeight > 0
          ? video.videoWidth / video.videoHeight
          : 16 / 9;
      canvas.width = 160;
      canvas.height = Math.max(90, Math.round(canvas.width / aspectRatio));

      const duration =
        Number.isFinite(video.duration) && video.duration > 0
          ? video.duration
          : 0;
      const sampleTimes =
        duration > 1
          ? [0.1, 0.35, 0.6, 0.85].map((ratio) =>
              Math.min(duration * ratio, Math.max(duration - 0.1, 0)),
            )
          : [0];

      const ratios: number[] = [];
      let sampleIndex = 0;

      const captureCurrentFrame = () => {
        try {
          ratios.push(sampleFrame());
        } catch (error) {
          cleanup();
          reject(
            error instanceof Error
              ? error
              : new Error("Could not inspect the video."),
          );
          return;
        }

        sampleIndex += 1;

        if (sampleIndex >= sampleTimes.length) {
          cleanup();
          const averageRatio =
            ratios.reduce((sum, value) => sum + value, 0) / ratios.length;
          const strongestRatio = Math.max(...ratios);
          resolve(averageRatio >= 0.18 || strongestRatio >= 0.28);
          return;
        }

        video.currentTime = sampleTimes[sampleIndex];
      };

      video.onseeked = captureCurrentFrame;
      video.currentTime = sampleTimes[0];
    };

    video.onerror = () => {
      cleanup();
      reject(new Error("Could not inspect the uploaded video."));
    };

    video.src = videoUrl;
  });
}

function App() {
  const editorOrder: Array<"hours" | "minutes" | "seconds"> = [
    "hours",
    "minutes",
    "seconds",
  ];
  const [workSeconds, setWorkSeconds] = useState(25 * 60);
  const [restSeconds, setRestSeconds] = useState(5 * 60);
  const [isVideoMuted, setIsVideoMuted] = useState(true);
  const [selectedPhase, setSelectedPhase] = useState<Phase>("work");
  const [activePhase, setActivePhase] = useState<Phase>("work");
  const [timeLeft, setTimeLeft] = useState<number | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [isEditorOpen, setIsEditorOpen] = useState(false);
  const [isHelpOpen, setIsHelpOpen] = useState(false);
  const [uploadingAsset, setUploadingAsset] = useState<
    "video" | "audio" | null
  >(null);
  const [showGreenScreenWarning, setShowGreenScreenWarning] = useState(false);
  const [uploadSizeError, setUploadSizeError] = useState<string | null>(null);
  const [pendingVideoFile, setPendingVideoFile] = useState<File | null>(null);
  const [activeEditorPart, setActiveEditorPart] = useState<
    "hours" | "minutes" | "seconds"
  >("hours");
  const [editorHours, setEditorHours] = useState("00");
  const [editorMinutes, setEditorMinutes] = useState("25");
  const [editorSeconds, setEditorSeconds] = useState("00");
  const [videoName, setVideoName] = useState<string | null>(null);
  const [audioName, setAudioName] = useState<string | null>(null);
  const [videoPreviewUrl, setVideoPreviewUrl] = useState<string | null>(null);
  const intervalRef = useRef<number | null>(null);
  const editorHoursRef = useRef<HTMLInputElement | null>(null);
  const editorMinutesRef = useRef<HTMLInputElement | null>(null);
  const editorSecondsRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    return () => {
      if (intervalRef.current !== null) {
        window.clearInterval(intervalRef.current);
      }

      if (videoPreviewUrl) {
        URL.revokeObjectURL(videoPreviewUrl);
      }
    };
  }, [videoPreviewUrl]);

  const clearTimer = () => {
    if (intervalRef.current !== null) {
      window.clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
  };

  const signalForceStop = () => {
    localStorage.setItem(CAT_FORCE_STOP_SIGNAL_KEY, String(Date.now()));
  };

  const closeCatWindow = async () => {
    const existingWindow = await WebviewWindow.getByLabel("cat-attack");
    if (existingWindow) {
      await existingWindow.close();
    }
  };

  const getPhaseSeconds = (phase: Phase) =>
    phase === "work" ? workSeconds : restSeconds;

  const getPhaseLabel = (phase: Phase) =>
    phase === "work" ? "Work Time" : "Rest Time";

  const toEditorParts = (totalSeconds: number) => {
    const safeSeconds = Math.max(1, Math.floor(totalSeconds));
    const hours = Math.floor(safeSeconds / 3600);
    const minutes = Math.floor((safeSeconds % 3600) / 60);
    const seconds = safeSeconds % 60;

    return {
      hours: hours.toString().padStart(2, "0"),
      minutes: minutes.toString().padStart(2, "0"),
      seconds: seconds.toString().padStart(2, "0"),
    };
  };

  const formatTime = (sec: number | null, forceFull = false) => {
    if (sec === null) {
      return forceFull ? "00:00:00" : "0:00";
    }

    const totalSeconds = Math.max(0, Math.floor(sec));
    const hours = Math.floor(totalSeconds / 3600);
    const mins = Math.floor((totalSeconds % 3600) / 60);
    const secs = totalSeconds % 60;

    if (forceFull || hours > 0) {
      return `${hours.toString().padStart(2, "0")}:${mins
        .toString()
        .padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
    }

    return `${mins}:${secs.toString().padStart(2, "0")}`;
  };

  const updatePhaseSeconds = (phase: Phase, nextValue: number) => {
    const safeValue = Math.max(1, nextValue);

    if (phase === "work") {
      setWorkSeconds(safeValue);
    } else {
      setRestSeconds(safeValue);
    }

    if (!isRunning && selectedPhase === phase) {
      setTimeLeft(safeValue);
    }
  };

  useEffect(() => {
    if (!isRunning) {
      setTimeLeft(getPhaseSeconds(selectedPhase));
    }
  }, [selectedPhase, isRunning, workSeconds, restSeconds]);

  const openEditor = () => {
    if (isRunning) {
      return;
    }

    const parts = toEditorParts(getPhaseSeconds(selectedPhase));
    setEditorHours(parts.hours);
    setEditorMinutes(parts.minutes);
    setEditorSeconds(parts.seconds);
    setActiveEditorPart("hours");
    setIsEditorOpen(true);
  };

  const closeEditor = () => {
    setIsEditorOpen(false);
  };

  const normalizeEditorValue = (
    part: "hours" | "minutes" | "seconds",
    rawValue: string,
  ) => {
    const parsedValue = parseInt(rawValue || "0", 10) || 0;

    if (part === "hours") {
      return Math.max(0, parsedValue).toString().padStart(2, "0");
    }

    return Math.min(59, Math.max(0, parsedValue)).toString().padStart(2, "0");
  };

  const saveEditor = () => {
    const normalizedHours = normalizeEditorValue("hours", editorHours);
    const normalizedMinutes = normalizeEditorValue("minutes", editorMinutes);
    const normalizedSeconds = normalizeEditorValue("seconds", editorSeconds);
    const hours = Math.max(0, parseInt(normalizedHours, 10) || 0);
    const minutes = Math.min(
      59,
      Math.max(0, parseInt(normalizedMinutes, 10) || 0),
    );
    const seconds = Math.min(
      59,
      Math.max(0, parseInt(normalizedSeconds, 10) || 0),
    );
    const totalSeconds = Math.max(1, hours * 3600 + minutes * 60 + seconds);

    setEditorHours(normalizedHours);
    setEditorMinutes(normalizedMinutes);
    setEditorSeconds(normalizedSeconds);
    updatePhaseSeconds(selectedPhase, totalSeconds);
    setIsEditorOpen(false);
  };

  const getEditorRef = (part: "hours" | "minutes" | "seconds") => {
    if (part === "hours") {
      return editorHoursRef;
    }

    if (part === "minutes") {
      return editorMinutesRef;
    }

    return editorSecondsRef;
  };

  const focusEditorPart = (part: "hours" | "minutes" | "seconds") => {
    setActiveEditorPart(part);
    window.requestAnimationFrame(() => {
      const input = getEditorRef(part).current;
      if (input) {
        input.focus();
        input.select();
      }
    });
  };

  const setEditorPart = (
    part: "hours" | "minutes" | "seconds",
    rawValue: string,
  ) => {
    const digitsOnly = rawValue.replace(/\D/g, "");
    const trimmedValue = digitsOnly.slice(0, 2);

    if (part === "hours") {
      setEditorHours(trimmedValue);
      if (trimmedValue.length === 2) {
        focusEditorPart("minutes");
      }
      return;
    }

    if (trimmedValue === "") {
      if (part === "minutes") {
        setEditorMinutes("");
      } else {
        setEditorSeconds("");
      }
      return;
    }

    const boundedValue = Math.min(
      59,
      parseInt(trimmedValue, 10) || 0,
    ).toString();

    if (part === "minutes") {
      setEditorMinutes(boundedValue);
      if (trimmedValue.length === 2) {
        focusEditorPart("seconds");
      }
    } else {
      setEditorSeconds(boundedValue);
    }
  };

  const stepEditorPart = (
    part: "hours" | "minutes" | "seconds",
    direction: "up" | "down",
  ) => {
    const step = direction === "up" ? 1 : -1;

    if (part === "hours") {
      const nextValue = Math.max(
        0,
        (parseInt(editorHours || "0", 10) || 0) + step,
      );
      setEditorHours(nextValue.toString().padStart(2, "0"));
      setActiveEditorPart("hours");
      return;
    }

    if (part === "minutes") {
      const currentValue = parseInt(editorMinutes || "0", 10) || 0;
      const nextValue = Math.min(59, Math.max(0, currentValue + step));
      setEditorMinutes(nextValue.toString().padStart(2, "0"));
      setActiveEditorPart("minutes");
      return;
    }

    const currentValue = parseInt(editorSeconds || "0", 10) || 0;
    const nextValue = Math.min(59, Math.max(0, currentValue + step));
    setEditorSeconds(nextValue.toString().padStart(2, "0"));
    setActiveEditorPart("seconds");
  };

  const commitEditorPart = (part: "hours" | "minutes" | "seconds") => {
    if (part === "hours") {
      setEditorHours(normalizeEditorValue("hours", editorHours));
      return;
    }

    if (part === "minutes") {
      setEditorMinutes(normalizeEditorValue("minutes", editorMinutes));
      return;
    }

    setEditorSeconds(normalizeEditorValue("seconds", editorSeconds));
  };

  const handleEditorKeyDown = (
    part: "hours" | "minutes" | "seconds",
    e: React.KeyboardEvent<HTMLInputElement>,
  ) => {
    const currentIndex = editorOrder.indexOf(part);

    if (e.key === "ArrowUp") {
      e.preventDefault();
      stepEditorPart(part, "up");
      return;
    }

    if (e.key === "ArrowDown") {
      e.preventDefault();
      stepEditorPart(part, "down");
      return;
    }

    if (e.key === "ArrowLeft" && currentIndex > 0) {
      e.preventDefault();
      focusEditorPart(editorOrder[currentIndex - 1]);
      return;
    }

    if (e.key === "ArrowRight" && currentIndex < editorOrder.length - 1) {
      e.preventDefault();
      focusEditorPart(editorOrder[currentIndex + 1]);
      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      saveEditor();
      return;
    }

    const currentValue =
      part === "hours"
        ? editorHours
        : part === "minutes"
          ? editorMinutes
          : editorSeconds;

    if (
      e.key === "Backspace" &&
      currentValue.length === 0 &&
      currentIndex > 0
    ) {
      e.preventDefault();
      focusEditorPart(editorOrder[currentIndex - 1]);
    }
  };

  const finalizeVideoUpload = async (file: File) => {
    await Promise.all([readVideoDuration(file), storeCatVideo(file)]);

    if (videoPreviewUrl) {
      URL.revokeObjectURL(videoPreviewUrl);
    }

    const previewUrl = URL.createObjectURL(file);
    setVideoPreviewUrl(previewUrl);
    setVideoName(file.name);
  };

  const finalizeAudioUpload = async (file: File) => {
    await storeCatAudio(file);
    setAudioName(file.name);
  };

  const closeWarningModal = () => {
    setShowGreenScreenWarning(false);
    setPendingVideoFile(null);
  };

  const closeUploadSizeError = () => {
    setUploadSizeError(null);
  };

  const closeHelpModal = () => {
    setIsHelpOpen(false);
  };

  const continueVideoUpload = async () => {
    if (!pendingVideoFile) {
      closeWarningModal();
      return;
    }

    try {
      setUploadingAsset("video");
      await finalizeVideoUpload(pendingVideoFile);
      setShowGreenScreenWarning(false);
      setPendingVideoFile(null);
    } catch (error) {
      console.error(error);
      setShowGreenScreenWarning(false);
      setPendingVideoFile(null);
    } finally {
      setUploadingAsset(null);
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";

    if (!file) {
      return;
    }

    if (!file.type.startsWith("video/")) {
      alert("Please choose a video file.");
      return;
    }

    if (file.size > MAX_VIDEO_UPLOAD_BYTES) {
      setUploadSizeError("Video files must be 100 MB or smaller.");
      return;
    }

    try {
      setUploadingAsset("video");
      const looksGreenScreen = await detectLikelyGreenScreen(file);

      if (!looksGreenScreen) {
        setPendingVideoFile(file);
        setShowGreenScreenWarning(true);
        return;
      }

      await finalizeVideoUpload(file);
    } catch (error) {
      console.error(error);
    } finally {
      setUploadingAsset(null);
    }
  };

  const handleAudioUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";

    if (!file) {
      return;
    }

    if (!file.type.startsWith("audio/")) {
      alert("Please choose an audio file.");
      return;
    }

    if (file.size > MAX_AUDIO_UPLOAD_BYTES) {
      setUploadSizeError("Audio files must be 25 MB or smaller.");
      return;
    }

    try {
      setUploadingAsset("audio");
      await finalizeAudioUpload(file);
    } catch (error) {
      console.error(error);
      alert("Could not upload the audio file. Please try another one.");
    } finally {
      setUploadingAsset(null);
    }
  };

  const openCatWindow = async (restDurationSeconds: number) => {
    if (!videoName) {
      alert("Please upload a green screen video first.");
      return;
    }

    localStorage.setItem("catVideoMuted", String(isVideoMuted));
    localStorage.setItem(CAT_REST_STARTED_AT_KEY, String(Date.now()));
    localStorage.setItem(
      CAT_REST_ENDS_AT_KEY,
      String(Date.now() + restDurationSeconds * 1000),
    );
    await closeCatWindow();

    const catWindow = new WebviewWindow("cat-attack", {
      url: "/?mode=cat-attack",
      fullscreen: true,
      decorations: false,
      alwaysOnTop: true,
      focus: true,
      transparent: true,
      shadow: false,
      skipTaskbar: true,
      backgroundColor: [0, 0, 0, 0],
      title: "Doro",
    });

    void catWindow.once("tauri://error", (event) => {
      console.error("Cat window failed to open:", event);
    });

    await catWindow.once("tauri://created", async () => {
      await catWindow.setFocus();
      await catWindow.setIgnoreCursorEvents(false);
      console.log("Cat window opened");
    });
  };

  const runPhase = (phase: Phase) => {
    clearTimer();

    const totalSeconds = getPhaseSeconds(phase);
    setSelectedPhase(phase);
    setActivePhase(phase);
    setTimeLeft(totalSeconds);
    setIsRunning(true);

    intervalRef.current = window.setInterval(() => {
      setTimeLeft((prev) => {
        if (prev === null || prev <= 1) {
          clearTimer();
          setIsRunning(false);

          if (phase === "work") {
            const restDurationSeconds = getPhaseSeconds("rest");
            setActivePhase("rest");
            setTimeLeft(restDurationSeconds);
            void openCatWindow(restDurationSeconds);
            window.setTimeout(() => {
              runPhase("rest");
            }, 0);
            } else {
              setActivePhase("work");
              setTimeLeft(getPhaseSeconds(selectedPhase));
              localStorage.removeItem(CAT_REST_STARTED_AT_KEY);
              localStorage.removeItem(CAT_REST_ENDS_AT_KEY);
            }

          return 0;
        }

        return prev - 1;
      });
    }, 1000);
  };

  const startTimer = () => {
    if (!videoName) {
      alert("Please upload a green screen video first.");
      return;
    }

    if (isRunning) {
      return;
    }

    runPhase("work");
  };

  const stopTimer = () => {
    clearTimer();
    setIsRunning(false);
    setActivePhase("work");
    setTimeLeft(getPhaseSeconds(selectedPhase));
    localStorage.removeItem(CAT_REST_STARTED_AT_KEY);
    localStorage.removeItem(CAT_REST_ENDS_AT_KEY);
    void closeCatWindow();
  };

  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.key === CAT_FORCE_STOP_SIGNAL_KEY) {
        stopTimer();
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (isHelpOpen) {
          event.preventDefault();
          closeHelpModal();
          return;
        }
      }

      if (event.ctrlKey && event.altKey && event.key.toLowerCase() === "d") {
        event.preventDefault();
        signalForceStop();
        stopTimer();
      }
    };

    window.addEventListener("storage", handleStorage);
    window.addEventListener("keydown", handleKeyDown);

    return () => {
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isHelpOpen, selectedPhase]);

  const displayedSeconds = timeLeft ?? getPhaseSeconds(selectedPhase);

  return (
    <main className="app-shell">
      <section className="timer-card">
        <div className="timer-card-tools">
          <button
            type="button"
            className="help-trigger-button"
            onClick={() => setIsHelpOpen(true)}
          >
            Guide
          </button>
        </div>

        <div className="phase-switch">
          <div className="phase-switch-inner">
            <button
              type="button"
              className={`phase-chip ${selectedPhase === "work" ? "active" : ""}`}
              onClick={() => !isRunning && setSelectedPhase("work")}
              disabled={isRunning}
            >
              Work Time
            </button>
            <button
              type="button"
              className={`phase-chip ${selectedPhase === "rest" ? "active" : ""}`}
              onClick={() => !isRunning && setSelectedPhase("rest")}
              disabled={isRunning}
            >
              Rest Time
            </button>
          </div>
        </div>

        <button
          type="button"
          className={`timer-display ${isRunning ? "running" : ""}`}
          onClick={openEditor}
          disabled={isRunning}
        >
          <span className="countdown-label">
            {isRunning
              ? getPhaseLabel(activePhase)
              : getPhaseLabel(selectedPhase)}
          </span>
          <strong className="countdown-time full-format">
            {formatTime(displayedSeconds, true)}
          </strong>
        </button>

        <div className="button-row timer-actions">
          <button
            className="start-button"
            onClick={startTimer}
            disabled={isRunning || !videoName}
          >
            {isRunning ? "RUNNING" : "START"}
          </button>
          <button
            className="secondary-button"
            onClick={stopTimer}
            disabled={!isRunning}
          >
            STOP
          </button>
        </div>
      </section>

      <section className="info-layout">
        <aside className="video-panel">
          <div className="panel">
            <label className="sound-toggle sound-toggle-top">
              <input
                type="checkbox"
                className="sound-toggle-input"
                checked={!isVideoMuted}
                onChange={(e) => setIsVideoMuted(!e.target.checked)}
              />
              <span className="sound-toggle-slider" />
              <span className="sound-toggle-copy">
                <strong>{isVideoMuted ? "Custom Audio" : "Video Audio"}</strong>
                <small>
                  {isVideoMuted
                    ? "Custom audio is optional."
                    : "Use video audio only."}
                </small>
              </span>
            </label>

            <label
              className={`upload-card ${videoName ? "has-file" : ""}`}
              htmlFor="video-upload"
            >
              <span className="upload-card-topline">
                <span className="upload-meta-badge">Video asset</span>
                <span className="upload-limit">Up to 100 MB</span>
              </span>
              <span className="upload-dropzone">
                <span className="upload-content">
                  <span className="upload-title-row">
                    <span className="upload-title-copy">
                      <span className="upload-title">Green screen video</span>
                      <span className="upload-subtitle">
                        Upload the clip used during rest mode. A clean green
                        background works best.
                      </span>
                    </span>
                    <span className="upload-action">
                      {videoName ? "Replace file" : "Browse files"}
                    </span>
                  </span>
                  <span className="upload-hint-row">
                    <span className="upload-hint">Click to upload</span>
                  </span>
                  <span
                    className={`upload-file-display ${videoName ? "has-file" : ""}`}
                  >
                    <span className="upload-file-copy">
                      <span className="upload-file-label">
                        {videoName ? "Selected file" : "No file selected"}
                      </span>
                      <span className="upload-file-name">
                        {videoName ?? "Choose your video to get started"}
                      </span>
                    </span>
                  </span>
                </span>
              </span>
              <input
                id="video-upload"
                type="file"
                accept="video/*"
                onChange={handleFileUpload}
              />
            </label>

            {isVideoMuted && (
              <label
                className={`upload-card audio-upload-card ${audioName ? "has-file" : ""}`}
                htmlFor="audio-upload"
              >
                <span className="upload-card-topline">
                  <span className="upload-meta-badge">Optional audio</span>
                  <span className="upload-limit">Up to 25 MB</span>
                </span>
                <span className="upload-dropzone">
                  <span className="upload-content">
                    <span className="upload-title-row">
                      <span className="upload-title-copy">
                        <span className="upload-title">Custom Audio</span>
                        <span className="upload-subtitle">
                          Add music or sound for muted rest mode if you want
                          extra audio during playback.
                        </span>
                      </span>
                      <span className="upload-action">
                        {audioName ? "Replace file" : "Browse files"}
                      </span>
                    </span>
                    <span className="upload-hint-row">
                      <span className="upload-hint">Click to upload</span>
                    </span>
                    <span
                      className={`upload-file-display ${audioName ? "has-file" : ""}`}
                    >
                      <span className="upload-file-copy">
                        <span className="upload-file-label">
                          {audioName ? "Selected file" : "No file selected"}
                        </span>
                        <span className="upload-file-name">
                          {audioName ?? "Choose your audio to attach"}
                        </span>
                      </span>
                    </span>
                  </span>
                </span>
                <input
                  id="audio-upload"
                  type="file"
                  accept="audio/*"
                  onChange={handleAudioUpload}
                />
              </label>
            )}
          </div>
        </aside>
      </section>

      {isHelpOpen && (
        <div className="timer-editor-backdrop" onClick={closeHelpModal}>
          <div
            className="timer-editor-modal help-modal"
            onClick={(e) => e.stopPropagation()}
            aria-labelledby="how-to-use-title"
          >
            <div className="help-panel-header">
              <span className="help-panel-badge">Guide</span>
              <div className="timer-editor-header">
                <h2 id="how-to-use-title">How to use Doro</h2>
              </div>
            </div>

            <ol className="help-steps">
              <li>Upload a green screen video for your rest screen.</li>
              <li>
                Choose <strong>Video Audio</strong> to use the clip&apos;s sound,
                or switch to <strong>Custom Audio</strong> if you want a
                separate track.
              </li>
              <li>
                Set your work time and rest time by clicking the timer display.
              </li>
              <li>
                Press <strong>START</strong> to begin. When work time ends, the
                rest video takes over the screen.
              </li>
              <li>
                Press <strong>STOP</strong> before rest starts, or use{" "}
                <strong>{CAT_FORCE_STOP_SHORTCUT}</strong> during rest to force
                stop the session.
              </li>
            </ol>

            <div className="timer-editor-actions">
              <button
                type="button"
                className="editor-save-button"
                onClick={closeHelpModal}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {showGreenScreenWarning && (
        <div className="timer-editor-backdrop" onClick={closeWarningModal}>
          <div
            className="timer-editor-modal warning-modal"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="timer-editor-header">
              <h2>Video check</h2>
            </div>
            <p className="warning-copy">
              This video doesn&apos;t appear to have a clear green screen
              background. Continue anyway?
            </p>
            {pendingVideoFile && (
              <p className="warning-file-name">{pendingVideoFile.name}</p>
            )}
            <div className="timer-editor-actions">
              <button
                type="button"
                className="editor-save-button"
                onClick={continueVideoUpload}
              >
                Continue anyway
              </button>
              <button
                type="button"
                className="editor-cancel-button"
                onClick={closeWarningModal}
              >
                Choose another video
              </button>
            </div>
          </div>
        </div>
      )}

      {uploadSizeError && (
        <div className="timer-editor-backdrop" onClick={closeUploadSizeError}>
          <div
            className="timer-editor-modal warning-modal"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="timer-editor-header">
              <h2>Upload too large</h2>
            </div>
            <p className="warning-copy">{uploadSizeError}</p>
            <div className="timer-editor-actions">
              <button
                type="button"
                className="editor-save-button"
                onClick={closeUploadSizeError}
              >
                OK
              </button>
            </div>
          </div>
        </div>
      )}

      {uploadingAsset && (
        <div className="timer-editor-backdrop upload-loading-backdrop">
          <div className="timer-editor-modal upload-loading-modal">
            <div className="upload-loading-spinner" aria-hidden="true" />
            <div className="timer-editor-header">
              <h2>
                Uploading {uploadingAsset === "audio" ? "audio" : "video"}
              </h2>
            </div>
            <p className="upload-loading-copy">
              {uploadingAsset === "audio"
                ? "Saving your custom sound. This may take a moment."
                : "Checking and saving your video. This may take a moment."}
            </p>
          </div>
        </div>
      )}

      {isEditorOpen && (
        <div className="timer-editor-backdrop" onClick={closeEditor}>
          <div
            className="timer-editor-modal"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="timer-editor-header">
              <h2>Edit timer</h2>
            </div>

            <div
              className="timer-editor-wheel"
              role="group"
              aria-label="Edit timer duration"
            >
              <div className="timer-editor-chevron-row">
                <button
                  type="button"
                  className="timer-editor-chevron"
                  onClick={() => stepEditorPart("hours", "up")}
                  aria-label="Increase hours"
                >
                  ^
                </button>
                <button
                  type="button"
                  className="timer-editor-chevron"
                  onClick={() => stepEditorPart("minutes", "up")}
                  aria-label="Increase minutes"
                >
                  ^
                </button>
                <button
                  type="button"
                  className="timer-editor-chevron"
                  onClick={() => stepEditorPart("seconds", "up")}
                  aria-label="Increase seconds"
                >
                  ^
                </button>
              </div>

              <div className="timer-editor-time">
                <input
                  ref={editorHoursRef}
                  className={`timer-editor-input ${activeEditorPart === "hours" ? "active" : ""}`}
                  type="text"
                  inputMode="numeric"
                  maxLength={2}
                  value={editorHours}
                  onChange={(e) => setEditorPart("hours", e.target.value)}
                  onFocus={(e) => {
                    setActiveEditorPart("hours");
                    e.currentTarget.select();
                  }}
                  onBlur={() => commitEditorPart("hours")}
                  onKeyDown={(e) => handleEditorKeyDown("hours", e)}
                  aria-label="Hours"
                  placeholder="00"
                />
                <span className="timer-editor-separator">:</span>
                <input
                  ref={editorMinutesRef}
                  className={`timer-editor-input ${activeEditorPart === "minutes" ? "active" : ""}`}
                  type="text"
                  inputMode="numeric"
                  maxLength={2}
                  value={editorMinutes}
                  onChange={(e) => setEditorPart("minutes", e.target.value)}
                  onFocus={(e) => {
                    setActiveEditorPart("minutes");
                    e.currentTarget.select();
                  }}
                  onBlur={() => commitEditorPart("minutes")}
                  onKeyDown={(e) => handleEditorKeyDown("minutes", e)}
                  aria-label="Minutes"
                  placeholder="00"
                />
                <span className="timer-editor-separator">:</span>
                <input
                  ref={editorSecondsRef}
                  className={`timer-editor-input ${activeEditorPart === "seconds" ? "active" : ""}`}
                  type="text"
                  inputMode="numeric"
                  maxLength={2}
                  value={editorSeconds}
                  onChange={(e) => setEditorPart("seconds", e.target.value)}
                  onFocus={(e) => {
                    setActiveEditorPart("seconds");
                    e.currentTarget.select();
                  }}
                  onBlur={() => commitEditorPart("seconds")}
                  onKeyDown={(e) => handleEditorKeyDown("seconds", e)}
                  aria-label="Seconds"
                  placeholder="00"
                />
              </div>

              <div className="timer-editor-chevron-row">
                <button
                  type="button"
                  className="timer-editor-chevron"
                  onClick={() => stepEditorPart("hours", "down")}
                  aria-label="Decrease hours"
                >
                  v
                </button>
                <button
                  type="button"
                  className="timer-editor-chevron"
                  onClick={() => stepEditorPart("minutes", "down")}
                  aria-label="Decrease minutes"
                >
                  v
                </button>
                <button
                  type="button"
                  className="timer-editor-chevron"
                  onClick={() => stepEditorPart("seconds", "down")}
                  aria-label="Decrease seconds"
                >
                  v
                </button>
              </div>
            </div>

            <div className="timer-editor-actions">
              <button
                type="button"
                className="editor-save-button"
                onClick={saveEditor}
              >
                Save
              </button>
              <button
                type="button"
                className="editor-cancel-button"
                onClick={closeEditor}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}

export default App;
