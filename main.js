// --- デバッグログ ---
const log = (msg) => console.log(`[CCF DEBUG] ${msg}`);

// --- 定数 ---
const TARGET_BPM_MIN = 100;
const TARGET_BPM_MAX = 120;
const VERTICAL_ANGLE_THRESHOLD = 20; 
const MIN_PEAK_INTERVAL = 400; // 150BPM相当
const PAUSE_THRESHOLD_MS = 1500; // 1.5秒空いたら中断
const SMOOTHING_FACTOR = 0.4;
const DIFF_THRESHOLD = 0.003;             // Y差分の有意閾値
const DIRECTION_CONFIRM_FRAMES = 3;       // 方向確定に必要な連続フレーム数

// --- 状態管理 (計測ごとにリセット) ---
let isMeasuring = false;
let isUploadedVideo = false;
let currentFacingMode = 'user';

// CCF計算用データ
let isTrackingStarted = false; // 最初の圧迫でtrue
let startTime = 0;             // 最初の圧迫の時間
let lastPeakTime = 0;          // 最後にピークを検知した時間
let peakTimes = [];            // 全ピーク時刻の履歴
let pauseCount = 0;            // 中断回数
let isCurrentlyPaused = false; // 現在中断中か

// 統計用
let bpmList = [];
let resultsHistory = [];
let verticalSuccessCount = 0;
let totalPointsCount = 0;
let bestPostureFrame = null;
let maxWristY = 0;

// 解析一時変数
let lastY = 0;
let yDirection = 0;             // 1=下降確定中, -1=上昇確定中, 0=未確定
let descentStreak = 0;          // 連続下降フレーム数
let ascentStreak = 0;           // 連続上昇フレーム数
let descentDeepest = null;      // 下降中に到達した最深点 {y, now, angle}
let smoothedShoulder = { x: 0, y: 0 };
let smoothedWrist = { x: 0, y: 0 };

// --- DOM要素 ---
const screens = {
  intro: document.getElementById('screen-intro'),
  guide: document.getElementById('screen-guide'),
  measure: document.getElementById('screen-measure'),
  result: document.getElementById('screen-result'),
};

const videoElement = document.getElementById('input-video');
const canvasElement = document.getElementById('output-canvas');
const canvasCtx = canvasElement ? canvasElement.getContext('2d') : null;
const timerElement = document.getElementById('timer');
const bpmDisplayElement = document.getElementById('current-bpm-display');
const countdownElement = document.getElementById('countdown');
const inputVideoFile = document.getElementById('input-video-file');

// リアルタイム表示要素
const displayCCF = document.getElementById('display-ccf');
const displayPauseTime = document.getElementById('display-pause-time');
const displayPauseCount = document.getElementById('display-pause-count');

// --- 1. 初期化 ---

function resetAnalysisData() {
  log("Resetting data...");
  isTrackingStarted = false;
  startTime = 0;
  lastPeakTime = 0;
  peakTimes = [];
  pauseCount = 0;
  isCurrentlyPaused = false;
  
  bpmList = [];
  resultsHistory = [];
  verticalSuccessCount = 0;
  totalPointsCount = 0;
  bestPostureFrame = null;
  maxWristY = 0;
  
  lastY = 0;
  yDirection = 0;
  descentStreak = 0;
  ascentStreak = 0;
  descentDeepest = null;
  smoothedShoulder = { x: 0, y: 0 };
  smoothedWrist = { x: 0, y: 0 };
}

function showScreen(screenName) {
  Object.keys(screens).forEach(key => screens[key]?.classList.remove('active'));
  if (screens[screenName]) {
    screens[screenName].classList.add('active');
    if (screenName === 'measure') {
      resetUI();
      if (!isUploadedVideo) startCamera();
    } else if (screenName === 'intro') {
      stopCamera(); stopVideoFile();
    }
  }
}

function resetUI() {
  if (timerElement) timerElement.innerText = "00:00";
  if (bpmDisplayElement) bpmDisplayElement.innerText = "-- BPM";
  if (displayCCF) displayCCF.innerText = "--%";
  if (displayPauseTime) displayPauseTime.innerText = "0.0s";
  if (displayPauseCount) displayPauseCount.innerText = "0回";
  
  document.getElementById('btn-start')?.classList.remove('hidden');
  document.getElementById('btn-stop')?.classList.add('hidden');
}

// --- 2. MediaPipe ---

let pose = null, camera = null;
function initPose() {
  if (pose) return;
  const PoseClass = window.Pose || (window.mediapipe && window.mediapipe.Pose);
  if (!PoseClass) return;
  pose = new PoseClass({ locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/pose/${file}` });
  pose.setOptions({ modelComplexity: 1, smoothLandmarks: true, minDetectionConfidence: 0.5, minTrackingConfidence: 0.5 });
  pose.onResults(onResults);
}

function startCamera() {
  initPose();
  const CameraClass = window.Camera || (window.mediapipe && window.mediapipe.Camera);
  if (!CameraClass) return;
  videoElement.pause(); videoElement.srcObject = null; videoElement.src = "";
  if (camera) camera.stop();
  camera = new CameraClass(videoElement, {
    onFrame: async () => { if (pose && !isUploadedVideo) await pose.send({ image: videoElement }); },
    width: 640, height: 480, facingMode: currentFacingMode
  });
  camera.start();
}

function stopCamera() { if (camera) camera.stop(); }

async function startVideoFile(file) {
  isUploadedVideo = true; initPose(); stopCamera();
  videoElement.src = URL.createObjectURL(file);
  videoElement.onloadedmetadata = () => {
    showScreen('measure');
    if (canvasElement) { canvasElement.width = videoElement.videoWidth; canvasElement.height = videoElement.videoHeight; }
  };
  videoElement.load();
}
function stopVideoFile() { if (isUploadedVideo) { videoElement.pause(); isUploadedVideo = false; } }

// --- 3. 解析ロジック ---

function onResults(results) {
  if (!results.image || !canvasCtx) return;
  const w = results.image.width, h = results.image.height;
  if (canvasElement.width !== w || canvasElement.height !== h) {
    canvasElement.width = w; canvasElement.height = h;
  }
  
  canvasCtx.save();
  canvasCtx.clearRect(0, 0, w, h);
  canvasCtx.drawImage(results.image, 0, 0, w, h);
  
  if (results.poseLandmarks) {
    if (window.drawConnectors) {
      window.drawConnectors(canvasCtx, results.poseLandmarks, [[11, 13], [13, 15], [12, 14], [14, 16]], { color: '#ffffff', lineWidth: 4 });
      window.drawLandmarks(canvasCtx, [results.poseLandmarks[11], results.poseLandmarks[12], results.poseLandmarks[15], results.poseLandmarks[16]], { color: '#4ade80', radius: 6 });
    }
    if (isMeasuring) analyzePose(results.poseLandmarks, w, h, results.image);
  }
  canvasCtx.restore();
}

// 左右ランドマークの visibility 重み付き中点を返す。
// 両側が見えていれば中央寄り、片側が遮蔽されていれば見えている側に寄る。
function weightedMidpoint(a, b) {
  const wa = a.visibility ?? 1;
  const wb = b.visibility ?? 1;
  const total = wa + wb;
  if (total === 0) return { x: a.x, y: a.y };
  return {
    x: (a.x * wa + b.x * wb) / total,
    y: (a.y * wa + b.y * wb) / total,
  };
}

function analyzePose(landmarks, width, height, image) {
  const shoulder = weightedMidpoint(landmarks[11], landmarks[12]);
  const wrist = weightedMidpoint(landmarks[15], landmarks[16]);

  // スムージング
  if (smoothedShoulder.x === 0) {
    smoothedShoulder = { x: shoulder.x, y: shoulder.y };
    smoothedWrist = { x: wrist.x, y: wrist.y };
  } else {
    smoothedShoulder.x = shoulder.x * SMOOTHING_FACTOR + smoothedShoulder.x * (1 - SMOOTHING_FACTOR);
    smoothedShoulder.y = shoulder.y * SMOOTHING_FACTOR + smoothedShoulder.y * (1 - SMOOTHING_FACTOR);
    smoothedWrist.x = wrist.x * SMOOTHING_FACTOR + smoothedWrist.x * (1 - SMOOTHING_FACTOR);
    smoothedWrist.y = wrist.y * SMOOTHING_FACTOR + smoothedWrist.y * (1 - SMOOTHING_FACTOR);
  }

  const dx = (smoothedWrist.x - smoothedShoulder.x) * width;
  const dy = (smoothedWrist.y - smoothedShoulder.y) * height;
  const angle = Math.abs(Math.atan2(dx, dy) * 180 / Math.PI);
  
  const now = isUploadedVideo ? videoElement.currentTime * 1000 : performance.now();

  // リズム判定: ヒステリシス付き状態マシンで手首Yのピークを検出
  const currentY = smoothedWrist.y;
  if (lastY !== 0) {
    const diff = currentY - lastY;

    if (diff > DIFF_THRESHOLD) {
      // 下降フレーム
      descentStreak++;
      ascentStreak = 0;
      if (descentStreak >= DIRECTION_CONFIRM_FRAMES) yDirection = 1;
      // 下降確定中は最深点（時刻・角度・Y）を追跡
      if (yDirection === 1 && (!descentDeepest || currentY > descentDeepest.y)) {
        descentDeepest = { y: currentY, now, angle };
      }
    } else if (diff < -DIFF_THRESHOLD) {
      // 上昇フレーム
      ascentStreak++;
      descentStreak = 0;
      if (ascentStreak >= DIRECTION_CONFIRM_FRAMES && yDirection === 1) {
        yDirection = -1;
        // 蓄積した最深点をピークとして確定
        if (descentDeepest) {
          handlePeakDetected(
            descentDeepest.now,
            descentDeepest.angle,
            descentDeepest.y,
            width, height, image, landmarks
          );
          descentDeepest = null;
        }
      }
    }
    // |diff| < DIFF_THRESHOLD: ストリーク維持（微小ジッターで方向リセットしない）
  }
  lastY = currentY;

  // リアルタイムの中断・CCF更新（ピーク間隔のチェック）
  if (isTrackingStarted) {
    updateCCFRealtime(now);
  }
}

function handlePeakDetected(now, angle, currentY, width, height, image, landmarks) {
  if (!isTrackingStarted) {
    isTrackingStarted = true;
    startTime = now;
    lastPeakTime = now;
    peakTimes.push(now);
    log("First compression detected! Tracking started.");
    return;
  }

  const interval = now - lastPeakTime;
  if (interval > MIN_PEAK_INTERVAL) {
    peakTimes.push(now);

    // リズム統計
    const bpm = 60000 / interval;
    if (bpm > 40 && bpm < 220) {
      bpmList.push(bpm);
      if (bpmDisplayElement) bpmDisplayElement.innerText = `${Math.round(bpm)} BPM`;
    }

    // 垂直統計
    totalPointsCount++;
    if (angle <= VERTICAL_ANGLE_THRESHOLD) verticalSuccessCount++;
    resultsHistory.push({ angle, time: now });

    // 中断からの復帰チェック（フラグのリセットのみ。中断時間は履歴から算出）
    if (isCurrentlyPaused) {
      isCurrentlyPaused = false;
      log(`Resumed from pause after ${interval}ms.`);
    }

    // 最深部フレーム保存
    if (currentY > maxWristY) {
      maxWristY = currentY;
      const offCanvas = document.createElement('canvas');
      offCanvas.width = width; offCanvas.height = height;
      offCanvas.getContext('2d').drawImage(image, 0, 0);
      bestPostureFrame = { image: offCanvas, angle: angle, landmarks: landmarks };
    }

    lastPeakTime = now;
  }
}

function updateCCFRealtime(now) {
  const timeSinceLastPeak = now - lastPeakTime;

  if (timeSinceLastPeak > PAUSE_THRESHOLD_MS) {
    if (!isCurrentlyPaused) {
      isCurrentlyPaused = true;
      pauseCount++;
      log(`Pause detected! Count: ${pauseCount}`);
    }
  }
}

// リアルタイム更新用タイマー（毎秒実行）
let uiUpdateInterval = null;
function startUIUpdate() {
  uiUpdateInterval = setInterval(() => {
    if (!isMeasuring || !isTrackingStarted) return;
    
    const now = isUploadedVideo ? videoElement.currentTime * 1000 : performance.now();
    const elapsedTotal = now - startTime;

    const effectivePauseTime = calculateTotalPause(now);
    const activeTime = elapsedTotal - effectivePauseTime;
    const ccf = elapsedTotal > 0 ? Math.max(0, Math.min(100, (activeTime / elapsedTotal) * 100)) : 0;

    if (displayCCF) displayCCF.innerText = `${Math.round(ccf)}%`;
    if (displayPauseTime) displayPauseTime.innerText = `${(effectivePauseTime / 1000).toFixed(1)}s`;
    if (displayPauseCount) displayPauseCount.innerText = `${pauseCount}回`;
    
    if (timerElement) {
      const sec = Math.floor(elapsedTotal / 1000);
      const m = Math.floor(sec / 60).toString().padStart(2, '0');
      const s = (sec % 60).toString().padStart(2, '0');
      timerElement.innerText = `${m}:${s}`;
    }
  }, 200);
}

function calculateTotalPause(currentTime) {
  // ピーク履歴を走査し、1.5秒超のギャップを合計する
  let total = 0;
  for (let i = 1; i < peakTimes.length; i++) {
    const gap = peakTimes[i] - peakTimes[i - 1];
    if (gap > PAUSE_THRESHOLD_MS) total += gap;
  }
  // 末尾：最後のピークから現在までの未確定ギャップも、1.5秒超なら加算
  if (peakTimes.length > 0) {
    const tailGap = currentTime - peakTimes[peakTimes.length - 1];
    if (tailGap > PAUSE_THRESHOLD_MS) total += tailGap;
  }
  return total;
}

// --- 4. 計測フロー ---

async function startMeasurement() {
  resetAnalysisData();
  isMeasuring = true;
  document.getElementById('btn-start').classList.add('hidden');
  document.getElementById('btn-stop').classList.remove('hidden');
  
  if (isUploadedVideo) {
    videoElement.currentTime = 0;
    videoElement.play();
    processVideoFrame();
  }
  startUIUpdate();
}

async function processVideoFrame() {
  if (isUploadedVideo && !videoElement.paused && !videoElement.ended) {
    if (pose) await pose.send({ image: videoElement });
    requestAnimationFrame(processVideoFrame);
  } else if (isUploadedVideo && videoElement.ended) {
    finishMeasurement();
  }
}

function finishMeasurement() {
  isMeasuring = false;
  if (uiUpdateInterval) clearInterval(uiUpdateInterval);
  stopCamera();
  stopVideoFile();
  calculateFinalResults();
  showScreen('result');
}

// --- 5. 結果計算 ---

function calculateFinalResults() {
  if (!isTrackingStarted) return;

  const now = isUploadedVideo ? videoElement.currentTime * 1000 : performance.now();
  const elapsedTotal = now - startTime;
  
  // 最終的な中断時間の集計
  const finalPauseTime = calculateTotalPause(now);
  const activeTime = elapsedTotal - finalPauseTime;
  const ccf = elapsedTotal > 0 ? Math.round((activeTime / elapsedTotal) * 100) : 0;

  document.getElementById('final-ccf').innerText = ccf;
  document.getElementById('res-total-pause-time').innerText = `${(finalPauseTime / 1000).toFixed(1)}秒`;
  document.getElementById('res-pause-count').innerText = `${pauseCount}回`;
  
  const avgBpm = bpmList.length > 0 ? Math.round(bpmList.reduce((a, b) => a + b, 0) / bpmList.length) : "--";
  document.getElementById('res-avg-bpm').innerText = avgBpm;
  
  const verticalScore = totalPointsCount > 0 ? Math.round((verticalSuccessCount / totalPointsCount) * 100) : 0;
  document.getElementById('res-vertical-score').innerText = `${verticalScore}%`;

  // ランク判定
  const rankText = document.getElementById('final-rank-text');
  if (ccf >= 80) {
    rankText.innerText = "素晴らしい！プロフェッショナルな維持率です。";
    if (window.confetti) window.confetti({ particleCount: 150, spread: 70, origin: { y: 0.6 } });
  } else if (ccf >= 60) {
    rankText.innerText = "良好です。さらに中断を減らす意識をしましょう。";
  } else {
    rankText.innerText = "中断時間が長くなっています。チームでの連携を見直しましょう。";
  }

  // アドバイス
  const advice = document.getElementById('advice-text');
  let adviceMsg = "";
  if (ccf < 80) adviceMsg += "CCF 80%以上が推奨されます。絶え間ない圧迫を意識してください。 ";
  if (pauseCount > 5) adviceMsg += "中断回数が多いです。交代のタイミングをスムーズにしましょう。 ";
  if (verticalScore < 70) adviceMsg += "疲労により腕が曲がっている可能性があります。 ";
  advice.innerText = adviceMsg || "完璧なパフォーマンスです。この技術を維持しましょう。";

  // ベスト姿勢表示
  if (bestPostureFrame) {
    const pc = document.getElementById('posture-canvas'), pct = document.getElementById('posture-check-container');
    pct.classList.remove('hidden');
    pc.width = bestPostureFrame.image.width; pc.height = bestPostureFrame.image.height;
    const ctx = pc.getContext('2d');
    ctx.drawImage(bestPostureFrame.image, 0, 0);
  }
}

// --- 6. イベントリスナー ---

document.addEventListener('click', (e) => {
  const tid = e.target.closest('button')?.id || e.target.id;
  if (!tid) return;
  switch (tid) {
    case 'btn-to-guide': isUploadedVideo = false; showScreen('guide'); break;
    case 'btn-to-measure': showScreen('measure'); break;
    case 'btn-back-to-intro':
    case 'btn-back-to-intro-from-measure':
    case 'btn-back-to-intro-final': showScreen('intro'); break;
    case 'btn-start': startMeasurement(); break;
    case 'btn-stop': finishMeasurement(); break;
    case 'btn-retry': showScreen('measure'); break;
    case 'btn-upload-trigger': if (inputVideoFile) inputVideoFile.click(); break;
    case 'btn-switch-camera': currentFacingMode = currentFacingMode === 'user' ? 'environment' : 'user'; if (!isUploadedVideo) startCamera(); break;
  }
});

if (inputVideoFile) inputVideoFile.addEventListener('change', (e) => { if (e.target.files[0]) startVideoFile(e.target.files[0]); });

showScreen('intro');
window.addEventListener('resize', () => { if (!isUploadedVideo && canvasElement) { canvasElement.width = canvasElement.clientWidth; canvasElement.height = canvasElement.clientHeight; } });
