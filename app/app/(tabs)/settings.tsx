import {
  SafeAreaView,
  Text,
  View,
  StyleSheet,
  KeyboardAvoidingView,
  Platform,
  TouchableOpacity,
  TextInput,
  Alert,
  ActivityIndicator,
  ScrollView,
  Animated,
  Dimensions,
  Switch,
  Linking,
} from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useEffect, useRef, useState } from "react";
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import type { BottomTabNavigationProp } from "@react-navigation/bottom-tabs";
import { useOwnerId } from "../../hooks/useOwnerId";
import { apiFetch } from "../../lib/api";
import { normalizeUsage, normalizeUsageDetail } from "../../lib/usage";
import { signOut, useAuthSession } from "../../lib/auth";
import { LoginButtons } from "../../components/LoginButtons";
import AudioRecord from "react-native-audio-record";
import { acquireMic, releaseMic } from "../../lib/micOwner";
import { Audio } from "expo-av";
import * as DocumentPicker from "expo-document-picker";
import * as FileSystem from "expo-file-system";
import Sound from "react-native-sound";
import { Buffer } from "buffer";
import { VOICE_EFFECTS, applyVoiceEffect, decodeWav, encodeWav, type VoiceEffectId } from "../../lib/voiceEffects";
import { fetchTtsAudio } from "../../lib/ttsOnly";
import {
  DEFAULT_STT_CHOICE, STT_MODEL_STORAGE_KEY, STT_WAIT_OPTIONS, STT_WAIT_STORAGE_KEY,
  loadSttChoice, loadSttOptions, sttModelOptions, type SttChoice, type SttOptions,
} from "../../lib/sttModel";

const SCREEN_WIDTH = Dimensions.get("window").width;

const PRIVACY_URL = "https://toytalker.zakicorp.com/privacy.html";
type SettingsScreen = "main" | "account" | "stt-select" | "character-list" | "character-edit" | "voice-select" | "llm-select" | "version" | "usage" | "usage-detail" | "custom-voice-list" | "custom-voice-record";
const KEEP_ON_TAB_LEAVE: SettingsScreen[] = ["character-edit", "voice-select", "llm-select", "custom-voice-record"];

type CharacterItem = {
  character_id: string;
  name: string;
  description: string;
  owner_id: string;
  voice_id: string;
  llm_id?: string;
  personality_prompt?: string;
};

type VoiceItem = {
  voice_id: string;
  label: string;
  provider: string;
  vendor_id: string;
  is_default?: boolean;
};

type LlmItem = {
  llm_id: string;
  label: string;
  provider: string;
  model_id: string;
  is_default?: boolean;
};

// プロバイダー一覧はvoicesテーブルから動的に取得

const PERSONALITY_TEMPLATES = [
  { label: "海賊",   prompt: "あなたは明るく威勢の良い海賊です。「〜でさあ」「〜じゃな」など海賊らしい口調で話してください。" },
  { label: "忍者",   prompt: "あなたは冷静で謙虚な忍者です。「〜にございます」「〜でござる」など忍者らしい口調で話してください。" },
  { label: "博士",   prompt: "あなたは発明好きの博士です。「〜なのじゃ」「なるほど！」など、知識豊富で熱心な口調で話してください。" },
  { label: "魔法使い", prompt: "あなたは不思議な魔法使いです。「〜じゃよ」「ふむふむ」など、神秘的で優しい口調で話してください。" },
  { label: "フリー入力", prompt: "" },
];

// 描画で例外が出てもアプリを終了させず、この画面だけ「表示できませんでした」にする（components/ScreenError.tsx）
export { ErrorBoundary } from "../../components/ScreenError";

export default function Settings() {
  const ownerId = useOwnerId();
  const auth = useAuthSession();
  const [authBusy, setAuthBusy] = useState(false);
  const [screen, setScreen] = useState<SettingsScreen>("main");
  const slideAnim = useRef(new Animated.Value(0)).current;

  const navigateTo = (next: SettingsScreen, direction: "forward" | "back" = "forward") => {
    const from = direction === "forward" ? SCREEN_WIDTH : -SCREEN_WIDTH;
    slideAnim.setValue(from);
    setScreen(next);
    Animated.timing(slideAnim, {
      toValue: 0,
      duration: 280,
      useNativeDriver: true,
    }).start();
  };

  // STT設定
  const [sttMode, setSttMode] = useState<"local" | "soniox">("soniox");
  const [sttChoice, setSttChoice] = useState<SttChoice>(DEFAULT_STT_CHOICE);
  const [sttOptions, setSttOptions] = useState<SttOptions | null>(null); // サーバーが配った選択肢（app/lib/sttModel.ts）

  // 相槌設定
  const [backchannelEnabled, setBackchannelEnabled] = useState(true);

  // キャラクター管理
  const [characters, setCharacters] = useState<CharacterItem[]>([]);
  const [charsLoading, setCharsLoading] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // キャラクター編集（新規作成も兼用）
  const [editingCharacter, setEditingCharacter] = useState<CharacterItem | null>(null); // null = 新規作成
  const [charName, setCharName] = useState("");
  const [charDesc, setCharDesc] = useState("");
  const [charPrompt, setCharPrompt] = useState("");
  // 初期値はサーバの is_default エントリを採用（loadVoices/loadLlms 取得後に充当）
  const [charVoiceId, setCharVoiceId] = useState("");
  const [charLlmId, setCharLlmId] = useState("");
  const [selectedTemplate, setSelectedTemplate] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // ボイス一覧
  const [voices, setVoices] = useState<VoiceItem[]>([]);
  const [voicesLoading, setVoicesLoading] = useState(false);

  // LLM一覧
  const [llms, setLlms] = useState<LlmItem[]>([]);
  const [llmsLoading, setLlmsLoading] = useState(false);

  // 利用状況
  const [usageData, setUsageData] = useState<any>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  // 利用額は日本時間の日付で区切る（サーバーの usage と同じ）。端末の時間帯に関係なく JST の今月
  const jstMonthNow = () => new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 7);
  const [usageMonth, setUsageMonth] = useState(jstMonthNow);
  const [expandedApi, setExpandedApi] = useState<string | null>(null);
  const [expandedDevice, setExpandedDevice] = useState<string | null>(null);
  const [usageDetailData, setUsageDetailData] = useState<any>(null);
  const [usageDetailLoading, setUsageDetailLoading] = useState(false);
  const [usageDetailDate, setUsageDetailDate] = useState("");

  useEffect(() => {
    (async () => {
      const saved = await AsyncStorage.getItem("sttMode");
      if (saved === "local" || saved === "soniox") setSttMode(saved);
      setSttOptions(await loadSttOptions());
      setSttChoice(await loadSttChoice());
      const bcSaved = await AsyncStorage.getItem("backchannelEnabled");
      if (bcSaved === "false") setBackchannelEnabled(false);
    })();
  }, []);

  const loadUsage = async (month: string) => {
    if (!ownerId) return;
    setUsageLoading(true);
    try {
      const res = await apiFetch(`/usage?owner_id=${encodeURIComponent(ownerId)}&month=${month}`);
      setUsageData(normalizeUsage(await res.json()));
    } catch (e) {
      console.error("[Usage] error:", e);
    } finally {
      setUsageLoading(false);
    }
  };

  const openUsage = () => {
    const month = jstMonthNow();
    setUsageMonth(month);
    setExpandedApi(null);
    setExpandedDevice(null);
    loadUsage(month);
    navigateTo("usage");
  };

  const changeMonth = (delta: number) => {
    const [y, m] = usageMonth.split("-").map(Number);
    const d = new Date(y, m - 1 + delta, 1);
    const next = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    setUsageMonth(next);
    setExpandedApi(null);
    setExpandedDevice(null);
    loadUsage(next);
  };

  // 為替の行: rate_date はECB公表の基準日（月次Lambdaが毎月1日に前月末の値を保存）。古い行は fetched_at だけ
  const formatRateLabel = (r: { month?: string; rate?: number | string; rate_date?: string; fetched_at?: string }) => {
    const monthText = r.month ? `${Number(r.month.slice(5, 7))}月の` : "";
    const asOf = r.rate_date ?? r.fetched_at?.slice(0, 10);
    const asOfText = asOf ? `（${Number(asOf.slice(5, 7))}月${Number(asOf.slice(8, 10))}日時点）` : "";
    return `${monthText}為替レート: 1 USD = ${r.rate}円${asOfText}`;
  };
  const formatCost = (v: number) => {
    if (v >= 1) return `${Math.round(v * 10) / 10}`;
    if (v >= 0.01) return v.toFixed(2);
    if (v > 0) return v.toFixed(3);
    return "0";
  };

  const formatMonthLabel = (month: string) => {
    const [y, m] = month.split("-");
    return `${y}年${parseInt(m)}月`;
  };

  const API_LABELS: Record<string, string> = { llm: "LLM（言語モデル）", tts: "TTS（音声合成）", stt: "STT（音声認識）", tool: "Tool（外部API）" };
  const API_TYPES = ["stt", "llm", "tts", "tool"];

  const CHART_COLORS: Record<string, string> = {
    stt: "#34C759", llm: "#007AFF", tts: "#FF9500", tool: "#8E8E93",
    // プロバイダ別の色
    openai: "#10A37F", google: "#4285F4", gemini: "#886FBF",
    anthropic: "#D97706", elevenlabs: "#F472B6", fishaudio: "#6366F1",
    sakura: "#EC4899", soniox: "#34C759", cartesia: "#0EA5E9", serper: "#8E8E93", brave: "#FB542B",
  };

  type PieSlice = { label: string; value: number; color: string };

  const PieChart = ({ slices }: { slices: PieSlice[] }) => {
    const total = slices.reduce((s, d) => s + d.value, 0);
    if (total <= 0) return null;
    const filtered = slices.filter(d => d.value > 0).map(d => ({ ...d, pct: d.value / total }));

    return (
      <View style={{ alignItems: "center", marginVertical: 12 }}>
        <Text style={{ fontSize: 12, color: "#999", marginBottom: 4 }}>合計</Text>
        <Text style={{ fontSize: 20, fontWeight: "700", color: "#333", marginBottom: 12 }}>{formatCost(total)}円</Text>
        <View style={{ flexDirection: "row", width: "100%", height: 20, borderRadius: 10, overflow: "hidden", backgroundColor: "#f0f0f0" }}>
          {filtered.map((seg, i) => (
            <View key={i} style={{ flex: seg.pct, backgroundColor: seg.color }} />
          ))}
        </View>
        <View style={s.legendRow}>
          {filtered.map((p, i) => (
            <View key={i} style={s.legendItem}>
              <View style={[s.legendDot, { backgroundColor: p.color }]} />
              <Text style={s.legendText}>{p.label} {Math.round(p.pct * 100)}% ({formatCost(p.value)}円)</Text>
            </View>
          ))}
        </View>
      </View>
    );
  };

  const openUsageDetail = (date: string) => {
    if (!ownerId) return;
    setUsageDetailDate(date);
    setUsageDetailData(null);
    setUsageDetailLoading(true);
    navigateTo("usage-detail");
    if (characters.length === 0) loadCharacters();
    apiFetch(`/usage/detail?owner_id=${encodeURIComponent(ownerId)}&date=${date}`)
      .then(r => r.json())
      .then(data => setUsageDetailData(normalizeUsageDetail(data)))
      .catch(e => console.error("[UsageDetail] error:", e))
      .finally(() => setUsageDetailLoading(false));
  };

  const handleSttChange = async (value: "local" | "soniox") => {
    setSttMode(value);
    await AsyncStorage.setItem("sttMode", value);
    navigateTo("main", "back");
  };

  // 音声認識の画面を開くたびに読み直す（一覧はチャット画面が一時キーを取ったときに更新される）
  useEffect(() => {
    if (screen !== "stt-select") return;
    (async () => {
      setSttOptions(await loadSttOptions());
      setSttChoice(await loadSttChoice());
    })();
  }, [screen]);

  // Soniox のモデル・話し終わりの待ち。画面に留まる（続けて別の選択肢と聞き比べるため）。次の発話から効く
  const handleSttChoiceChange = async (next: SttChoice) => {
    setSttChoice(next);
    await AsyncStorage.multiSet([[STT_MODEL_STORAGE_KEY, next.model], [STT_WAIT_STORAGE_KEY, next.wait]]);
  };

  // ---- キャラクター一覧 ----
  const loadCharacters = async () => {
    if (!ownerId) return;
    setCharsLoading(true);
    try {
      const res = await apiFetch(`/characters?owner_id=${encodeURIComponent(ownerId)}`, { retries: 2 });
      const data = await res.json();
      setCharacters(data.characters ?? []);
    } catch (e: any) {
      Alert.alert("エラー", `キャラクター一覧の取得に失敗しました\n(${e?.message ?? e})`);
    } finally {
      setCharsLoading(false);
    }
  };

  const loadVoices = async () => {
    setVoicesLoading(true);
    try {
      const res = await apiFetch(`/voices`, { retries: 2 });
      const data = await res.json();
      const list: VoiceItem[] = data.voices ?? [];
      setVoices(list);
      // 未選択（新規作成・voice_id未設定キャラ）のときだけデフォルトを充当
      setCharVoiceId((cur) => cur || (list.find((v) => v.is_default)?.voice_id ?? list[0]?.voice_id ?? ""));
    } catch (e: any) {
      Alert.alert("エラー", `ボイス一覧の取得に失敗しました\n(${e?.message ?? e})`);
    } finally {
      setVoicesLoading(false);
    }
  };

  const loadLlms = async () => {
    setLlmsLoading(true);
    try {
      const res = await apiFetch(`/llms`, { retries: 2 });
      const data = await res.json();
      const list: LlmItem[] = data.llms ?? [];
      setLlms(list);
      // 未選択（新規作成・llm_id未設定キャラ）のときだけデフォルトを充当
      setCharLlmId((cur) => cur || (list.find((l) => l.is_default)?.llm_id ?? list[0]?.llm_id ?? ""));
    } catch (e: any) {
      Alert.alert("エラー", `LLM一覧の取得に失敗しました\n(${e?.message ?? e})`);
    } finally {
      setLlmsLoading(false);
    }
  };

  // カスタムボイス
  type CustomVoiceItem = { voice_id: string; label: string; vendor_id: string; owner_id?: string; created_at?: string; provider?: string };
  // "ZakiCorpVox" は画面の選択肢の名前。サーバーへは provider "ZakiCorp" + engine "voxcpm2" で送る（ZakiCorp の2つ目のエンジン）
  type CvProvider = "Cartesia" | "ZakiCorp" | "ZakiCorpVox";
  const [cvProvider, setCvProvider] = useState<CvProvider>("Cartesia");
  const [customVoices, setCustomVoices] = useState<CustomVoiceItem[]>([]);
  const [customVoicesLoading, setCustomVoicesLoading] = useState(false);
  const [cvName, setCvName] = useState("");
  const [cvRecording, setCvRecording] = useState(false);
  const [cvRecordSeconds, setCvRecordSeconds] = useState(0);
  const [cvRegistering, setCvRegistering] = useState(false);
  const cvTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const cvWavPathRef = useRef<string>("");
  const [editingVoiceId, setEditingVoiceId] = useState<string | null>(null);
  const [editingVoiceLabel, setEditingVoiceLabel] = useState("");
  const [cvUploadedFile, setCvUploadedFile] = useState<{ uri: string; name: string; mimeType: string; durationSec: number } | null>(null);
  // Cartesiaのクローンは長めの音声のほうが似るので10秒、ZakiCorpは従来どおり5秒。
  // ZakiCorp V2 は下の文章を読み切れる10秒（文章どおりに読んだ録音を手本にするので、読み終わったあとの雑談は頼まない）
  const CV_DURATION = cvProvider === "ZakiCorp" ? 5 : 10;
  const CV_GUIDE_SENTENCE = "こんにちは！今日はとてもいい天気ですね。一緒にお散歩に行きませんか？楽しいお話をたくさんしましょう。";
  const CV_GUIDE_TEXT = `以下の文章を、普段の声で読み上げてください：\n\n「${CV_GUIDE_SENTENCE}」`
    + (cvProvider === "Cartesia" ? "\n\n読み終わっても時間が残っていたら、好きな食べ物や今日あったことを、そのまま話し続けてください。" : "");
  const CV_PROVIDER_LABEL: Record<CvProvider, string> = { Cartesia: "Cartesia（高品質）", ZakiCorp: "ZakiCorp（β版）", ZakiCorpVox: "ZakiCorp V2（β版）" };
  const changeCvProvider = (p: CvProvider) => {
    if (cvRecording || p === cvProvider) return;
    setCvProvider(p);
    setCvRecordSeconds(0);
    cvWavPathRef.current = "";
  };

  const loadCustomVoices = async () => {
    if (!ownerId) return;
    setCustomVoicesLoading(true);
    try {
      const res = await apiFetch(`/custom-voices?owner_id=${encodeURIComponent(ownerId)}`, { retries: 2 });
      const data = await res.json();
      setCustomVoices(data.voices ?? []);
    } catch (e: any) {
      Alert.alert("エラー", `カスタムボイス一覧の取得に失敗しました\n(${e?.message ?? e})`);
    } finally {
      setCustomVoicesLoading(false);
    }
  };

  const openCustomVoiceList = () => {
    loadCustomVoices();
    navigateTo("custom-voice-list");
  };

  const openCustomVoiceRecord = () => {
    setCvName("");
    setCvRecordSeconds(0);
    setCvRecording(false);
    cvWavPathRef.current = "";
    setCvUploadedFile(null);
    setCvStep("record");
    setCvCreated(null);
    setCvConsent(false);
    navigateTo("custom-voice-record");
  };

  const startCvRecording = async () => {
    try {
      if (Platform.OS === "android") {
        const granted = await (await import("react-native")).PermissionsAndroid.request(
          (await import("react-native")).PermissionsAndroid.PERMISSIONS.RECORD_AUDIO
        );
        if (granted !== "granted") { Alert.alert("エラー", "マイクの権限が必要です"); return; }
      } else {
        const { status } = await Audio.requestPermissionsAsync();
        if (status !== "granted") { Alert.alert("エラー", "マイクの権限が必要です"); return; }
      }

      // マイクの持ち主になる。会話画面が録音中（発話待ち）なら、そちらを止めてから始める（録音器は1つしかない。lib/micOwner.ts）
      await acquireMic("custom-voice", () => stopCvRecordingRef.current());
      await Audio.setAudioModeAsync({ allowsRecordingIOS: true, playsInSilentModeIOS: true });

      const wavFile = "custom_voice_recording.wav";
      AudioRecord.init({ sampleRate: 24000, channels: 1, bitsPerSample: 16, audioSource: 6, wavFile });
      await AudioRecord.start();
      setCvRecording(true);
      setCvRecordSeconds(0);

      cvTimerRef.current = setInterval(() => {
        setCvRecordSeconds(prev => {
          if (prev + 1 >= CV_DURATION) {
            stopCvRecording();
            return CV_DURATION;
          }
          return prev + 1;
        });
      }, 1000);
    } catch (e: any) {
      Alert.alert("エラー", `録音開始に失敗しました: ${e?.message ?? e}`);
    }
  };

  const stopCvRecording = async () => {
    if (cvTimerRef.current) { clearInterval(cvTimerRef.current); cvTimerRef.current = null; }
    try {
      const filePath = await AudioRecord.stop();
      cvWavPathRef.current = filePath;
    } catch {}
    releaseMic("custom-voice");
    setCvRecording(false);
    await Audio.setAudioModeAsync({ allowsRecordingIOS: false });
  };

  // 別のタブへ移ったら最初のページに戻す（戻ってきたときに途中のページが残らないように）。
  // キャラクター編集（とそこから開くボイス・LLMの選択）とクローンボイスの録音は、入力途中が消えないように残す（録音中なら録音だけ止める）。
  // 今いるタブのアイコンをもう一度押したときは、どのページからでも最初に戻す（ページの「戻る」と同じく録音は止める）
  const navigation = useNavigation<BottomTabNavigationProp<any>>();
  const screenRef = useRef(screen);
  screenRef.current = screen;
  const cvRecordingRef = useRef(false);
  cvRecordingRef.current = cvRecording;
  const stopCvRecordingRef = useRef(stopCvRecording);
  stopCvRecordingRef.current = stopCvRecording;
  // 声の候補の片付け（下で定義する cleanupCvFiles / stopCvSound を後から入れる）
  const cleanupCvFilesRef = useRef<() => void>(() => {});
  const stopCvSoundRef = useRef<() => void>(() => {});
  const resetToMain = useCallback(() => {
    if (cvRecordingRef.current) stopCvRecordingRef.current();
    setCvUploadedFile(null);
    // 作りかけの声の候補・試聴の音声は消す（作ったボイスは一覧に残る）
    cleanupCvFilesRef.current();
    setCvStep("record");
    setCvCreated(null);
    slideAnim.setValue(0);
    setScreen("main");
  }, [slideAnim]);
  useFocusEffect(
    useCallback(() => () => {
      if (KEEP_ON_TAB_LEAVE.includes(screenRef.current)) {
        if (cvRecordingRef.current) stopCvRecordingRef.current();
        stopCvSoundRef.current();
        return;
      }
      resetToMain();
    }, [resetToMain])
  );
  useEffect(
    () => navigation.addListener("tabPress", () => { if (navigation.isFocused()) resetToMain(); }),
    [navigation, resetToMain]
  );

  // ---- 録音 → 声の候補をえらぶ → クローンを作って試聴 → 登録 / 作り直し ----
  // 候補と試聴の音声はスマホ内（cache）だけに置き、登録完了・キャンセル・録り直しで消す
  const CV_TMP_DIR = `${FileSystem.cacheDirectory}voice-candidates/`;
  const CV_PREVIEW_TEXT = "こんにちは！この声、どうかな？今日もいっしょに、たくさんお話ししようね。";
  const [cvStep, setCvStep] = useState<"record" | "pick" | "preview">("record");
  const [cvCandidates, setCvCandidates] = useState<{ id: VoiceEffectId; uri: string }[]>([]);
  const [cvPicked, setCvPicked] = useState<VoiceEffectId>("raw");
  const [cvPreparing, setCvPreparing] = useState(false);
  const [cvCreated, setCvCreated] = useState<{ voice_id: string; label: string; provider?: string } | null>(null);
  const [cvPreviewUri, setCvPreviewUri] = useState<string | null>(null);
  const [cvPreviewBusy, setCvPreviewBusy] = useState(false);
  const [cvPlaying, setCvPlaying] = useState<string | null>(null);
  // 声を外部（Cartesia は米国）へ送ることと、本人か許可を得た声であることの同意。ボイスを作るたびに確認する
  const [cvConsent, setCvConsent] = useState(false);
  const cvSoundRef = useRef<Sound | null>(null);

  const stopCvSound = () => {
    try { cvSoundRef.current?.stop(); cvSoundRef.current?.release(); } catch {}
    cvSoundRef.current = null;
    setCvPlaying(null);
  };

  const playCvSound = async (uri: string, key: string) => {
    stopCvSound();
    try { await Audio.setAudioModeAsync({ allowsRecordingIOS: false, playsInSilentModeIOS: true }); } catch {}
    Sound.setCategory("Playback");
    const snd = new Sound(uri.replace("file://", ""), "", (err) => {
      if (err) { cvSoundRef.current = null; setCvPlaying(null); Alert.alert("エラー", "再生に失敗しました"); return; }
      cvSoundRef.current = snd;
      setCvPlaying(key);
      snd.play(() => {
        snd.release();
        if (cvSoundRef.current === snd) { cvSoundRef.current = null; setCvPlaying(null); }
      });
    });
  };

  // 候補・試聴の音声と元の録音を消す（声のデータを端末にも残さない）
  const cleanupCvFiles = () => {
    stopCvSound();
    FileSystem.deleteAsync(CV_TMP_DIR, { idempotent: true }).catch(() => {});
    if (cvWavPathRef.current) {
      const p = cvWavPathRef.current.startsWith("file://") ? cvWavPathRef.current : `file://${cvWavPathRef.current}`;
      FileSystem.deleteAsync(p, { idempotent: true }).catch(() => {});
    }
    // アップロードしたファイルの端末内コピー（DocumentPicker が cache に置いたもの）も消す
    if (cvUploadedFile && /\/cache/i.test(cvUploadedFile.uri)) FileSystem.deleteAsync(cvUploadedFile.uri, { idempotent: true }).catch(() => {});
    setCvCandidates([]);
    setCvPreviewUri(null);
  };
  cleanupCvFilesRef.current = cleanupCvFiles;
  stopCvSoundRef.current = stopCvSound;

  const recordingUri = () =>
    cvWavPathRef.current.startsWith("file://") ? cvWavPathRef.current : `file://${cvWavPathRef.current}`;
  const uploadUri = () =>
    !cvUploadedFile ? "" : cvUploadedFile.uri.startsWith("file://") ? cvUploadedFile.uri : `file://${cvUploadedFile.uri}`;
  // 加工できるのは録音と wav のファイルだけ（mp3 / m4a などは JS で PCM に戻せない）
  const canApplyEffects = !cvUploadedFile || /\.wav$/i.test(cvUploadedFile.name) || /wav/i.test(cvUploadedFile.mimeType);

  // 録音から加工した声の候補を作る（JS の計算だけ。数十ms 程度）
  const prepareCandidates = async () => {
    if (!cvWavPathRef.current && !cvUploadedFile) { Alert.alert("エラー", "まず録音するかファイルを選択してください"); return; }
    setCvPreparing(true);
    try {
      await FileSystem.deleteAsync(CV_TMP_DIR, { idempotent: true });
      await FileSystem.makeDirectoryAsync(CV_TMP_DIR, { intermediates: true });
      const b64 = await FileSystem.readAsStringAsync(cvUploadedFile ? uploadUri() : recordingUri(), { encoding: FileSystem.EncodingType.Base64 });
      const pcm = decodeWav(new Uint8Array(Buffer.from(b64, "base64")));
      const list: { id: VoiceEffectId; uri: string }[] = [];
      for (const fx of VOICE_EFFECTS) {
        const uri = `${CV_TMP_DIR}${fx.id}.wav`;
        const wav = encodeWav(applyVoiceEffect(pcm, fx.id));
        await FileSystem.writeAsStringAsync(uri, Buffer.from(wav).toString("base64"), { encoding: FileSystem.EncodingType.Base64 });
        list.push({ id: fx.id, uri });
      }
      setCvCandidates(list);
      setCvPicked("raw");
      setCvStep("pick");
    } catch (e: any) {
      Alert.alert("エラー", `声の候補を作れませんでした: ${e?.message ?? e}`);
    } finally {
      setCvPreparing(false);
    }
  };

  // 出来上がったボイスでサンプル文を読ませて再生する
  const playCvPreview = async (voiceId: string) => {
    if (cvPreviewUri) { playCvSound(cvPreviewUri, "preview"); return; }
    setCvPreviewBusy(true);
    try {
      const { buf, format, fallback } = await fetchTtsAudio({ text: CV_PREVIEW_TEXT, voice_id: voiceId, owner_id: ownerId ?? undefined });
      // 作った声が混み合っていて別の声（ずんだもん）で返ってきたときは、試聴にならないので知らせる（保存もしない）
      if (fallback) {
        Alert.alert("混み合っています", "いまは作った声で読めませんでした。少し待ってから ▶ をもう一度押してください。");
        return;
      }
      await FileSystem.makeDirectoryAsync(CV_TMP_DIR, { intermediates: true }).catch(() => {});
      const uri = `${CV_TMP_DIR}preview-${Date.now()}.${format}`;
      await FileSystem.writeAsStringAsync(uri, Buffer.from(new Uint8Array(buf)).toString("base64"), { encoding: FileSystem.EncodingType.Base64 });
      setCvPreviewUri(uri);
      playCvSound(uri, "preview");
    } catch (e: any) {
      Alert.alert("エラー", `試聴の音声を作れませんでした: ${e?.message ?? e}`);
    } finally {
      setCvPreviewBusy(false);
    }
  };

  // 選んだ声（アップロードならそのファイル）でクローンを作り、試聴へ進む
  const registerCustomVoice = async () => {
    if (!cvName.trim()) { Alert.alert("エラー", "ボイス名を入力してください"); return; }
    if (!cvConsent) { Alert.alert("確認", "声の送り先と、本人か許可を得た声であることを確認して、チェックを入れてください"); return; }
    if (!cvWavPathRef.current && !cvUploadedFile) { Alert.alert("エラー", "まず録音するかファイルを選択してください"); return; }

    setCvRegistering(true);
    stopCvSound();
    try {
      const picked = cvCandidates.find(c => c.id === cvPicked);
      // 候補をえらんだならその wav、なければアップロードしたファイル（加工なし）か録音そのもの
      const fileUri = picked?.uri ?? (cvUploadedFile ? uploadUri() : recordingUri());
      const audioBase64 = await FileSystem.readAsStringAsync(fileUri, { encoding: FileSystem.EncodingType.Base64 });
      const mimeType = picked ? "audio/wav" : cvUploadedFile?.mimeType || "audio/wav";

      const res = await apiFetch(`/custom-voices`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          label: cvName.trim(), audio_base64: audioBase64, owner_id: ownerId, mime_type: mimeType,
          ...(cvProvider === "ZakiCorpVox"
            // 録音なら読んでもらった文章も送る（サーバーが録音と照らして、合っていれば書き起こしに使う）。ファイルのときは送らない
            ? { provider: "ZakiCorp", engine: "voxcpm2", ...(cvUploadedFile ? {} : { prompt_text: CV_GUIDE_SENTENCE }) }
            : { provider: cvProvider }),
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error ?? `HTTP ${res.status}`);
      }
      const result = await res.json();
      setCvCreated({ voice_id: result.voice_id, label: result.label, provider: result.provider });
      setCvPreviewUri(null);
      setCvStep("preview");
      playCvPreview(result.voice_id);
    } catch (e: any) {
      Alert.alert("エラー", `ボイス作成に失敗しました: ${e?.message ?? e}`);
    } finally {
      setCvRegistering(false);
    }
  };

  // 試聴して OK → 登録完了（ボイスは作った時点で一覧に入っている。端末の音声を消して一覧へ）
  const finishCustomVoice = () => {
    const label = cvCreated?.label;
    cleanupCvFiles();
    setCvCreated(null);
    setCvUploadedFile(null);
    setCvStep("record");
    navigateTo("custom-voice-list", "back");
    loadCustomVoices();
    if (label) Alert.alert("登録完了", `「${label}」のボイスを登録しました！`);
  };

  // 試聴してだめ → 作ったボイスを消して、声えらびに戻る（アップロードなら最初の画面へ）
  const redoCustomVoice = async () => {
    if (!cvCreated) return;
    stopCvSound();
    setCvRegistering(true);
    try {
      const res = await apiFetch(`/custom-voices/${encodeURIComponent(cvCreated.voice_id)}`, {
        method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ owner_id: ownerId }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setCvCreated(null);
      if (cvPreviewUri) FileSystem.deleteAsync(cvPreviewUri, { idempotent: true }).catch(() => {});
      setCvPreviewUri(null);
      setCvStep(cvCandidates.length ? "pick" : "record");
    } catch (e: any) {
      Alert.alert("エラー", `作ったボイスを消せませんでした（一覧から消せます）: ${e?.message ?? e}`);
    } finally {
      setCvRegistering(false);
    }
  };

  const uploadCustomVoice = async () => {
    if (!ownerId) return;
    try {
      // type を audio/* に絞ると Google Drive 等のクラウドではファイルが
      // グレーアウトして選択できない（iOS の File Provider が UTI を正しく
      // 返さないため）。全種別を許可し、選択後に拡張子/長さで検証する。
      const result = await DocumentPicker.getDocumentAsync({
        type: "*/*",
        copyToCacheDirectory: true,
      });
      if (result.canceled || !result.assets?.length) return;

      const asset = result.assets[0];
      const audioExtPattern = /\.(wav|mp3|m4a|aac|ogg|flac|aiff?|caf|opus)$/i;
      const looksAudio =
        (asset.mimeType && asset.mimeType.startsWith("audio/")) ||
        audioExtPattern.test(asset.name || "");
      if (!looksAudio) {
        Alert.alert("エラー", "音声ファイルを選択してください（wav / mp3 / m4a など）");
        return;
      }
      const maxSize = 10 * 1024 * 1024;
      if (asset.size && asset.size > maxSize) {
        Alert.alert("エラー", "ファイルサイズは10MB以下にしてください");
        return;
      }

      const { sound, status } = await Audio.Sound.createAsync({ uri: asset.uri });
      const durationSec = ((status as any).durationMillis ?? 0) / 1000;
      await sound.unloadAsync();

      if (durationSec < 3 || durationSec > 20) {
        Alert.alert("エラー", `音声の長さは3〜20秒にしてください（現在: ${durationSec.toFixed(1)}秒）`);
        return;
      }

      const fileName = asset.name?.replace(/\.[^.]+$/, "") || "upload";
      setCvUploadedFile({ uri: asset.uri, name: asset.name || "audio", mimeType: asset.mimeType || "audio/wav", durationSec });
      setCvName(fileName);
      setCvRecordSeconds(0);
      setCvRecording(false);
      cvWavPathRef.current = "";
      setCvStep("record");
      setCvCreated(null);
      setCvConsent(false);
      navigateTo("custom-voice-record");
    } catch (e: any) {
      Alert.alert("エラー", `ファイル選択に失敗しました: ${e?.message ?? e}`);
    }
  };

  const deleteCustomVoice = (voiceId: string) => {
    Alert.alert("削除確認", "このカスタムボイスを削除しますか？", [
      { text: "キャンセル", style: "cancel" },
      {
        text: "削除する", style: "destructive",
        onPress: async () => {
          try {
            await apiFetch(`/custom-voices/${encodeURIComponent(voiceId)}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ owner_id: ownerId }) });
            setCustomVoices(prev => prev.filter(v => v.voice_id !== voiceId));
          } catch {
            Alert.alert("エラー", "削除に失敗しました");
          }
        },
      },
    ]);
  };

  const openCharacterList = () => {
    navigateTo("character-list");
    loadCharacters();
  };

  const openCharacterEdit = (character: CharacterItem | null) => {
    setEditingCharacter(character);
    setCharName(character?.name ?? "");
    setCharDesc(character?.description ?? "");
    setCharPrompt(character?.personality_prompt ?? "");
    setCharVoiceId(character?.voice_id ?? "");
    setCharLlmId(character?.llm_id ?? "");
    setSelectedTemplate(null);
    navigateTo("character-edit");
    loadVoices();
    loadLlms();
  };

  const deleteCharacter = async (characterId: string) => {
    Alert.alert("削除確認", "このキャラクターを削除しますか？\nこの操作は元に戻せません。", [
      { text: "キャンセル", style: "cancel" },
      {
        text: "削除する", style: "destructive",
        onPress: async () => {
          setDeletingId(characterId);
          try {
            await apiFetch(`/characters/${encodeURIComponent(characterId)}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ owner_id: ownerId }) });
            setCharacters((prev) => prev.filter((c) => c.character_id !== characterId));
            navigateTo("character-list", "back");
          } catch {
            Alert.alert("エラー", "削除に失敗しました");
          } finally {
            setDeletingId(null);
          }
        },
      },
    ]);
  };

  const applyTemplate = (label: string, prompt: string) => {
    setSelectedTemplate(label);
    if (label !== "フリー入力") {
      setCharPrompt(prompt);
      if (!charName) setCharName(label);
    } else {
      setCharPrompt("");
    }
  };

  const saveCharacter = async () => {
    if (!charName.trim()) { Alert.alert("エラー", "名前を入力してください"); return; }
    setSaving(true);
    try {
      if (editingCharacter) {
        // 既存キャラ更新
        const res = await apiFetch(`/characters/${encodeURIComponent(editingCharacter.character_id)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: charName.trim(), description: charDesc.trim(), personality_prompt: charPrompt.trim(), voice_id: charVoiceId, llm_id: charLlmId }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } else {
        // 新規作成
        const res = await apiFetch(`/characters`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: charName.trim(), description: charDesc.trim(), personality_prompt: charPrompt.trim(), voice_id: charVoiceId, llm_id: charLlmId, owner_id: ownerId }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      }
      navigateTo("character-list", "back");
      loadCharacters();
    } catch {
      Alert.alert("エラー", "保存に失敗しました");
    } finally {
      setSaving(false);
    }
  };

  // ---- カスタムボイス録音/アップロード画面 ----
  if (screen === "custom-voice-record") {
    const isUpload = !!cvUploadedFile;
    const progress = cvRecordSeconds / CV_DURATION;
    const canRegister = isUpload || cvRecordSeconds >= CV_DURATION;

    // 戻る: 声えらびなら録音画面へ（録音は残す）。それ以外は一覧へ戻り、端末の音声を消す（作ったボイスは一覧に残る）
    const leaveCvRecord = () => {
      if (cvRecording) stopCvRecording();
      if (cvStep === "pick") {
        stopCvSound();
        FileSystem.deleteAsync(CV_TMP_DIR, { idempotent: true }).catch(() => {});
        setCvCandidates([]);
        setCvStep("record");
        return;
      }
      const created = !!cvCreated;
      cleanupCvFiles();
      setCvUploadedFile(null);
      setCvCreated(null);
      setCvStep("record");
      navigateTo("custom-voice-list", "back");
      if (created) loadCustomVoices();
    };

    // ボイスを作るボタンの上に置く同意のチェック（チェックするまでボタンは押せない）
    const renderCvConsent = () => (
      <View style={{ width: "100%", backgroundColor: "#FFF8E5", borderRadius: 12, padding: 14, gap: 10 }}>
        <TouchableOpacity onPress={() => setCvConsent(v => !v)} style={{ flexDirection: "row", gap: 10, alignItems: "flex-start" }} accessibilityRole="checkbox" accessibilityState={{ checked: cvConsent }}>
          <View style={{ width: 24, height: 24, borderRadius: 6, borderWidth: 2, borderColor: cvConsent ? "#007AFF" : "#bbb", backgroundColor: cvConsent ? "#007AFF" : "#fff", justifyContent: "center", alignItems: "center", marginTop: 1 }}>
            {cvConsent && <Text style={{ color: "#fff", fontSize: 15, fontWeight: "700" }}>✓</Text>}
          </View>
          <View style={{ flex: 1, gap: 4 }}>
            <Text style={{ fontSize: 14, color: "#333", lineHeight: 21 }}>・自分の声か、本人に許可をもらった声です</Text>
            <Text style={{ fontSize: 14, color: "#333", lineHeight: 21 }}>
              {cvProvider === "Cartesia"
                ? "・この声を音声合成サービス Cartesia（米国の会社）へ送り、声のデータを作って保存することに同意します"
                : "・この声を運営者の音声合成サーバー（日本）へ送り、声のデータを作って保存することに同意します"}
            </Text>
          </View>
        </TouchableOpacity>
        <Text style={{ fontSize: 12, color: "#888", lineHeight: 18 }}>
          {cvProvider === "ZakiCorpVox"
            // V2 が持つ声のデータは録音を符号化したもので、元の録音に近い音へ戻せる。「録音は残しません」とは書かない
            ? "録音のファイルは残しませんが、声のデータは録音をもとにした手本として運営者のサーバーに保存します。作ったボイスは一覧からいつでも消せます（声のデータも消えます）。"
            : `録音そのものは運営者のサーバーにもスマホにも残しません。作ったボイスは一覧からいつでも消せます${cvProvider === "Cartesia" ? "（Cartesia 側の声のデータも消えます）" : ""}。`}
          <Text style={{ color: "#007AFF" }} onPress={() => Linking.openURL(PRIVACY_URL)}> プライバシーポリシー</Text>
        </Text>
      </View>
    );

    const renderCvPick = () => (
      <ScrollView contentContainerStyle={[s.wrap, { paddingTop: 24 }]}>
        <Text style={{ fontSize: 15, color: "#555", lineHeight: 22 }}>
          ▶ で聞きくらべて、ボイスにしたい声をえらんでね。えらんだ声のままで、キャラクターがおしゃべりします。
        </Text>
        {VOICE_EFFECTS.map((fx) => {
          const c = cvCandidates.find(x => x.id === fx.id);
          const selected = cvPicked === fx.id;
          const playing = cvPlaying === fx.id;
          return (
            <TouchableOpacity
              key={fx.id}
              onPress={() => setCvPicked(fx.id)}
              style={{ flexDirection: "row", alignItems: "center", padding: 14, borderRadius: 12, borderWidth: 2,
                borderColor: selected ? "#007AFF" : "#e5e5e5", backgroundColor: selected ? "#E5F0FF" : "#fff", gap: 12 }}
            >
              <TouchableOpacity
                onPress={() => (playing ? stopCvSound() : c && playCvSound(c.uri, fx.id))}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: playing ? "#FF9500" : "#007AFF", justifyContent: "center", alignItems: "center" }}
              >
                <Text style={{ color: "#fff", fontSize: 18 }}>{playing ? "■" : "▶"}</Text>
              </TouchableOpacity>
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 17, fontWeight: selected ? "700" : "500", color: "#333" }}>{fx.label}</Text>
                <Text style={{ fontSize: 13, color: "#888", marginTop: 2 }}>{fx.note}</Text>
              </View>
              {selected && <Text style={{ fontSize: 20, color: "#007AFF" }}>✓</Text>}
            </TouchableOpacity>
          );
        })}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, marginTop: 8 }}>
          <Text style={{ fontSize: 16, fontWeight: "600", color: "#333" }}>ボイス名</Text>
          <TextInput style={[s.input, { flex: 1, marginTop: 0, fontSize: 18 }]} placeholder="例: パパ、ママ" value={cvName} onChangeText={setCvName} />
        </View>
        {renderCvConsent()}
        <TouchableOpacity
          style={[s.button, { marginTop: 8, backgroundColor: cvRegistering || !cvConsent ? "#ccc" : "#007AFF" }]}
          onPress={registerCustomVoice}
          disabled={cvRegistering || !cvConsent}
        >
          {cvRegistering ? <ActivityIndicator color="#fff" /> : <Text style={s.buttonText}>この声でボイスを作る</Text>}
        </TouchableOpacity>
        <TouchableOpacity onPress={() => { cleanupCvFiles(); cvWavPathRef.current = ""; setCvRecordSeconds(0); setCvStep("record"); }} style={{ alignItems: "center", paddingVertical: 8 }}>
          <Text style={{ color: "#007AFF", fontSize: 15 }}>録音しなおす</Text>
        </TouchableOpacity>
      </ScrollView>
    );

    const renderCvPreview = () => {
      const fxLabel = cvCandidates.length ? VOICE_EFFECTS.find(f => f.id === cvPicked)?.label : "ファイルの声";
      return (
        <ScrollView contentContainerStyle={[s.wrap, { alignItems: "center", paddingTop: 32 }]}>
          <Text style={{ fontSize: 22, fontWeight: "700", color: "#333" }}>「{cvCreated?.label}」ができたよ！</Text>
          <Text style={{ fontSize: 14, color: "#888" }}>{fxLabel}・{cvCreated?.provider ?? cvProvider}</Text>
          <View style={{ backgroundColor: "#f0f7ff", borderRadius: 16, padding: 20, width: "100%", marginTop: 12 }}>
            <Text style={{ fontSize: 15, color: "#555", lineHeight: 24 }}>{CV_PREVIEW_TEXT}</Text>
          </View>
          <TouchableOpacity
            onPress={() => (cvPlaying === "preview" ? stopCvSound() : cvCreated && playCvPreview(cvCreated.voice_id))}
            disabled={cvPreviewBusy || !cvCreated}
            style={{ width: 80, height: 80, borderRadius: 40, backgroundColor: cvPlaying === "preview" ? "#FF9500" : "#007AFF", justifyContent: "center", alignItems: "center", marginVertical: 16 }}
          >
            {cvPreviewBusy ? <ActivityIndicator color="#fff" /> : <Text style={{ color: "#fff", fontSize: 28 }}>{cvPlaying === "preview" ? "■" : "▶"}</Text>}
          </TouchableOpacity>
          <Text style={{ fontSize: 13, color: "#999", marginBottom: 12 }}>{cvPreviewBusy ? "声を作っています…" : "▶ でもう一度きけます"}</Text>
          <TouchableOpacity style={[s.button, { width: "100%", backgroundColor: cvRegistering ? "#ccc" : "#34C759" }]} onPress={finishCustomVoice} disabled={cvRegistering}>
            <Text style={s.buttonText}>これで登録する！</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[s.button, { width: "100%", backgroundColor: "#fff", borderWidth: 1, borderColor: "#ddd" }]} onPress={redoCustomVoice} disabled={cvRegistering}>
            {cvRegistering ? <ActivityIndicator /> : <Text style={[s.buttonText, { color: "#FF3B30" }]}>{cvCandidates.length ? "ちがう声にする（この声を消す）" : "やめる（この声を消す）"}</Text>}
          </TouchableOpacity>
        </ScrollView>
      );
    };
    return (
      <SafeAreaView style={s.root}>
        <Animated.View style={[s.flex, { transform: [{ translateX: slideAnim }] }]}>
          <View style={s.header}>
            <TouchableOpacity onPress={leaveCvRecord} hitSlop={{ top: 12, bottom: 12, left: 12, right: 24 }}>
              <Text style={s.back}>←</Text>
            </TouchableOpacity>
            <Text style={s.headerTitle}>{cvStep === "pick" ? "声をえらぶ" : cvStep === "preview" ? "できた声をきく" : isUpload ? "ファイルからボイス作成" : "ボイスを録音"}</Text>
          </View>
          {cvStep === "pick" ? renderCvPick() : cvStep === "preview" ? renderCvPreview() : (
          <ScrollView contentContainerStyle={[s.wrap, { alignItems: "center", paddingTop: 32 }]}>
            {isUpload ? (
              <>
                <Text style={{ fontSize: 24, fontWeight: "700", color: "#333", marginBottom: 24 }}>音声ファイルからボイス作成</Text>
                <View style={{ backgroundColor: "#f0f7ff", borderRadius: 16, padding: 20, marginBottom: 24, width: "100%" }}>
                  <Text style={{ fontSize: 15, color: "#555", lineHeight: 24 }}>
                    ファイル: {cvUploadedFile.name}{"\n"}
                    長さ: {cvUploadedFile.durationSec.toFixed(1)}秒
                  </Text>
                </View>
              </>
            ) : (
              <>
                <Text style={{ fontSize: 24, fontWeight: "700", color: "#333", marginBottom: 24 }}>あなたの声を録音しよう!</Text>
                <View style={{ backgroundColor: "#f0f7ff", borderRadius: 16, padding: 20, marginBottom: 24, width: "100%" }}>
                  <Text style={{ fontSize: 15, color: "#555", lineHeight: 24 }}>{CV_GUIDE_TEXT}</Text>
                </View>
              </>
            )}

            <View style={{ flexDirection: "row", alignItems: "center", width: "100%", marginBottom: 20, gap: 10 }}>
              <Text style={{ fontSize: 16, fontWeight: "600", color: "#333" }}>ボイス名</Text>
              <TextInput
                style={[s.input, { flex: 1, marginBottom: 0, fontSize: 18 }]}
                placeholder="例: パパ、ママ"
                value={cvName}
                onChangeText={setCvName}
              />
            </View>

            <View style={{ width: "100%", marginBottom: 20 }}>
              <Text style={{ fontSize: 13, color: "#666", marginBottom: 6 }}>作成に使うエンジン</Text>
              <View style={{ flexDirection: "row", gap: 8 }}>
                {(["Cartesia", "ZakiCorp", "ZakiCorpVox"] as CvProvider[]).map((p) => (
                  <TouchableOpacity
                    key={p}
                    onPress={() => changeCvProvider(p)}
                    disabled={cvRecording}
                    style={{ flex: 1, paddingVertical: 10, paddingHorizontal: 4, borderRadius: 10, borderWidth: 1, alignItems: "center", justifyContent: "center",
                      borderColor: cvProvider === p ? "#007AFF" : "#ddd", backgroundColor: cvProvider === p ? "#E5F0FF" : "#fff", opacity: cvRecording ? 0.5 : 1 }}
                  >
                    <Text style={{ fontSize: 13, textAlign: "center", fontWeight: cvProvider === p ? "700" : "500", color: cvProvider === p ? "#007AFF" : "#555" }}>{CV_PROVIDER_LABEL[p]}</Text>
                  </TouchableOpacity>
                ))}
              </View>
              {cvProvider === "Cartesia" && isUpload && !/\.(wav|mp3|ogg|flac)$/i.test(cvUploadedFile?.name ?? "") && (
                <Text style={{ fontSize: 12, color: "#FF3B30", marginTop: 6 }}>Cartesiaは wav / mp3 / ogg / flac のファイルに対応しています</Text>
              )}
            </View>

            {!isUpload && (
              <>
                <View style={{ width: "100%", height: 8, backgroundColor: "#e0e0e0", borderRadius: 4, marginBottom: 8 }}>
                  <View style={{ width: `${progress * 100}%`, height: "100%", backgroundColor: cvRecording ? "#FF3B30" : "#007AFF", borderRadius: 4 }} />
                </View>
                <Text style={{ fontSize: 14, color: "#999", marginBottom: 20 }}>
                  {cvRecording ? `録音中... ${cvRecordSeconds}/${CV_DURATION}秒` : cvRecordSeconds >= CV_DURATION ? "録音完了!" : `${CV_DURATION}秒間録音します`}
                </Text>
              </>
            )}

            {!isUpload && cvRecordSeconds < CV_DURATION ? (
              <TouchableOpacity
                style={{ width: 80, height: 80, borderRadius: 40, backgroundColor: cvRecording ? "#FF3B30" : "#007AFF", justifyContent: "center", alignItems: "center", marginBottom: 32 }}
                onPress={cvRecording ? stopCvRecording : startCvRecording}
              >
                {cvRecording ? (
                  <View style={{ width: 24, height: 24, backgroundColor: "#fff", borderRadius: 4 }} />
                ) : (
                  <View style={{ width: 24, height: 24, borderRadius: 12, backgroundColor: "#fff" }} />
                )}
              </TouchableOpacity>
            ) : canRegister ? (
              <>
              {!canApplyEffects && <View style={{ width: "100%", marginBottom: 12 }}>{renderCvConsent()}</View>}
              <TouchableOpacity
                style={[s.button, { width: "100%", marginBottom: 16, backgroundColor: cvRegistering || cvPreparing || (!canApplyEffects && !cvConsent) ? "#ccc" : "#007AFF" }]}
                onPress={canApplyEffects ? prepareCandidates : registerCustomVoice}
                disabled={cvRegistering || cvPreparing || (!canApplyEffects && !cvConsent)}
              >
                {cvRegistering || cvPreparing ? (
                  <ActivityIndicator color="#fff" />
                ) : (
                  <Text style={s.buttonText}>{canApplyEffects ? "いろんな声にしてみる →" : "このファイルでボイスを作る"}</Text>
                )}
              </TouchableOpacity>
              </>
            ) : null}

            {!isUpload && cvRecordSeconds >= CV_DURATION && !cvRegistering && (
              <TouchableOpacity onPress={() => { cleanupCvFiles(); setCvRecordSeconds(0); cvWavPathRef.current = ""; }}>
                <Text style={{ color: "#007AFF", fontSize: 15 }}>もう一度録音する</Text>
              </TouchableOpacity>
            )}
          </ScrollView>
          )}
        </Animated.View>
      </SafeAreaView>
    );
  }

  // ---- カスタムボイス一覧画面 ----
  if (screen === "custom-voice-list") {
    const userVoices = customVoices.filter(v => v.owner_id !== "system");

    const saveVoiceLabel = async (voiceId: string, newLabel: string) => {
      const original = customVoices.find(v => v.voice_id === voiceId)?.label;
      if (!newLabel.trim() || newLabel.trim() === original) {
        setEditingVoiceId(null);
        return;
      }
      try {
        const res = await apiFetch(`/custom-voices/${encodeURIComponent(voiceId)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ label: newLabel.trim() }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        setCustomVoices(prev => prev.map(v => v.voice_id === voiceId ? { ...v, label: newLabel.trim() } : v));
      } catch {
        Alert.alert("エラー", "名前の変更に失敗しました");
      }
      setEditingVoiceId(null);
    };

    const renderVoiceRow = (v: CustomVoiceItem, editable: boolean) => (
      <View key={v.voice_id} style={[s.navRow, { flexDirection: "column", alignItems: "flex-start", gap: 4 }]}>
        <View style={{ flexDirection: "row", justifyContent: "space-between", width: "100%", alignItems: "center" }}>
          {editingVoiceId === v.voice_id ? (
            <TextInput
              style={[s.input, { flex: 1, marginBottom: 0 }]}
              value={editingVoiceLabel}
              onChangeText={setEditingVoiceLabel}
              autoFocus
              onBlur={() => saveVoiceLabel(v.voice_id, editingVoiceLabel)}
              onSubmitEditing={() => saveVoiceLabel(v.voice_id, editingVoiceLabel)}
            />
          ) : (
            <TouchableOpacity
              style={{ flex: 1 }}
              onPress={() => { if (editable) { setEditingVoiceId(v.voice_id); setEditingVoiceLabel(v.label); } }}
            >
              <Text style={{ fontSize: 16, fontWeight: "600", color: "#333" }}>{v.label}<Text style={{ fontSize: 12, fontWeight: "400", color: "#999" }}>  {v.provider ?? "ZakiCorp"}</Text></Text>
            </TouchableOpacity>
          )}
          {editable && editingVoiceId !== v.voice_id && (
            <TouchableOpacity onPress={() => deleteCustomVoice(v.voice_id)}>
              <Text style={{ color: "#FF3B30", fontSize: 14 }}>削除</Text>
            </TouchableOpacity>
          )}
        </View>
      </View>
    );

    return (
      <SafeAreaView style={s.root}>
        <Animated.View style={[s.flex, { transform: [{ translateX: slideAnim }] }]}>
          <View style={s.header}>
            <TouchableOpacity onPress={() => navigateTo("main", "back")} hitSlop={{ top: 12, bottom: 12, left: 12, right: 24 }}>
              <Text style={s.back}>←</Text>
            </TouchableOpacity>
            <Text style={s.headerTitle}>カスタムボイス</Text>
          </View>
          <ScrollView contentContainerStyle={s.wrap} keyboardShouldPersistTaps="handled">
            {customVoicesLoading ? (
              <ActivityIndicator style={{ marginTop: 32 }} />
            ) : userVoices.length === 0 ? (
              <Text style={{ textAlign: "center", color: "#999", marginTop: 32, fontSize: 15 }}>まだカスタムボイスがありません</Text>
            ) : (
              userVoices.map(v => renderVoiceRow(v, true))
            )}

            <TouchableOpacity style={[s.button, { marginTop: 24 }]} onPress={openCustomVoiceRecord}>
              <Text style={s.buttonText}>+ 録音して作成</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[s.button, { marginTop: 10, backgroundColor: "#34C759" }]} onPress={uploadCustomVoice}>
              <Text style={s.buttonText}>+ ファイルから作成</Text>
            </TouchableOpacity>
          </ScrollView>
        </Animated.View>
      </SafeAreaView>
    );
  }

  // ---- 利用状況詳細画面（日次） ----
  if (screen === "usage-detail") {
    const convos = usageDetailData?.conversations ?? [];
    return (
      <SafeAreaView style={s.root}>
        <Animated.View style={[s.flex, { transform: [{ translateX: slideAnim }] }]}>
          <View style={s.header}>
            <TouchableOpacity onPress={() => navigateTo("usage", "back")} hitSlop={{ top: 12, bottom: 12, left: 12, right: 24 }}>
              <Text style={s.back}>←</Text>
            </TouchableOpacity>
            <Text style={s.headerTitle}>{usageDetailDate} の詳細</Text>
          </View>
          <ScrollView contentContainerStyle={s.wrap}>
            {usageDetailLoading ? (
              <ActivityIndicator style={{ marginTop: 32 }} />
            ) : convos.length === 0 ? (
              <Text style={s.emptyText}>この日の会話データはありません</Text>
            ) : (
              <>
                {/* 円グラフ: API種別×プロバイダ */}
                {(() => {
                  const sliceMap: Record<string, { label: string; value: number; color: string }> = {};
                  for (const c of convos) {
                    if (c.stt?.cost) {
                      const key = "STT";
                      if (!sliceMap[key]) sliceMap[key] = { label: key, value: 0, color: CHART_COLORS.stt };
                      sliceMap[key].value += c.stt.cost;
                    }
                    if (c.llm?.cost) {
                      const provider = c.llm.provider ?? "llm";
                      const key = `LLM(${provider})`;
                      if (!sliceMap[key]) sliceMap[key] = { label: key, value: 0, color: CHART_COLORS[provider] ?? CHART_COLORS.llm };
                      sliceMap[key].value += c.llm.cost;
                    }
                    if (c.tts?.cost) {
                      const provider = c.tts.provider ?? "tts";
                      const key = `TTS(${provider})`;
                      if (!sliceMap[key]) sliceMap[key] = { label: key, value: 0, color: CHART_COLORS[provider] ?? CHART_COLORS.tts };
                      sliceMap[key].value += c.tts.cost;
                    }
                    for (const t of c.tool?.items ?? []) {
                      if (!t.cost) continue;
                      const provider = t.provider ?? "tool";
                      const key = `Tool(${provider})`;
                      if (!sliceMap[key]) sliceMap[key] = { label: key, value: 0, color: CHART_COLORS[provider] ?? CHART_COLORS.tool };
                      sliceMap[key].value += t.cost;
                    }
                  }
                  const slices = Object.values(sliceMap).sort((a, b) => b.value - a.value);
                  return <PieChart slices={slices} />;
                })()}

                {/* 会話ごとの詳細（読み上げと相槌の行も並ぶ。キャラクター名の位置に「読み上げ」「相槌」と出す） */}
                {convos.map((c: any, i: number) => {
                  const time = c.timestamp ? new Date(c.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "";
                  const charName = c.source === "tts" ? "読み上げ" : c.source === "backchannel" ? "相槌" : characters.find(ch => ch.character_id === c.character_id)?.name ?? c.character_id ?? "";
                  const devLabel = c.device_name || (c.device_id === "app" ? "アプリ" : (c.device_id ?? ""));
                  return (
                    <View key={i} style={s.detailCard}>
                      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                        <Text style={s.detailTime}>{time}</Text>
                        <View style={{ flexDirection: "row", gap: 8 }}>
                          {charName ? <Text style={s.detailMeta}>{charName}</Text> : null}
                          {devLabel ? <Text style={s.detailMeta}>{devLabel}</Text> : null}
                        </View>
                      </View>
                      {c.user_message && (
                        <Text style={s.detailUserMsg} numberOfLines={2}>{c.user_message}</Text>
                      )}
                      <View style={s.detailCostList}>
                        {c.stt && (
                          <View style={s.detailCostRow}>
                            <Text style={s.detailCostLabel}>STT</Text>
                            <Text style={s.detailCostSub}>{c.stt.characters}文字</Text>
                            <Text style={s.detailCostValue}>{formatCost(c.stt.cost)} 円</Text>
                          </View>
                        )}
                        {c.llm && (
                          <View style={s.detailCostRow}>
                            <Text style={s.detailCostLabel}>LLM</Text>
                            <Text style={s.detailCostSub}>{c.llm.provider} / in:{c.llm.tokens_in} out:{c.llm.tokens_out}</Text>
                            <Text style={s.detailCostValue}>{formatCost(c.llm.cost)} 円</Text>
                          </View>
                        )}
                        {c.tts && (
                          <View style={s.detailCostRow}>
                            <Text style={s.detailCostLabel}>TTS</Text>
                            <Text style={s.detailCostSub}>{c.tts.provider} / {c.tts.characters}文字</Text>
                            <Text style={s.detailCostValue}>{formatCost(c.tts.cost)} 円</Text>
                          </View>
                        )}
                        {(c.tool?.items ?? []).map((t: any, j: number) => (
                          <View key={j} style={s.detailCostRow}>
                            <Text style={s.detailCostLabel}>Tool</Text>
                            <Text style={s.detailCostSub}>{t.provider} / {t.tool} {t.requests}回</Text>
                            <Text style={s.detailCostValue}>{formatCost(t.cost)} 円</Text>
                          </View>
                        ))}
                      </View>
                      <View style={s.detailTotalRow}>
                        <Text style={s.detailTotalLabel}>合計</Text>
                        <Text style={s.detailTotalValue}>{formatCost(c.total)} 円</Text>
                      </View>
                    </View>
                  );
                })}
              </>
            )}
          </ScrollView>
        </Animated.View>
      </SafeAreaView>
    );
  }

  // ---- 利用状況画面 ----
  if (screen === "usage") {
    const byApi = usageData?.by_api_type ?? {};
    const byDevice = usageData?.by_device ?? {};
    const rate = usageData?.exchange_rate;

    return (
      <SafeAreaView style={s.root}>
        <Animated.View style={[s.flex, { transform: [{ translateX: slideAnim }] }]}>
          <View style={s.header}>
            <TouchableOpacity onPress={() => navigateTo("main", "back")} hitSlop={{ top: 12, bottom: 12, left: 12, right: 24 }}>
              <Text style={s.back}>←</Text>
            </TouchableOpacity>
            <Text style={s.headerTitle}>利用状況</Text>
          </View>
          <ScrollView contentContainerStyle={s.wrap}>
            {/* 月選択 */}
            <View style={s.usageMonthRow}>
              <TouchableOpacity onPress={() => changeMonth(-1)} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
                <Text style={s.usageMonthArrow}>←</Text>
              </TouchableOpacity>
              <Text style={s.usageMonthText}>{formatMonthLabel(usageMonth)}</Text>
              <TouchableOpacity onPress={() => changeMonth(1)} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
                <Text style={s.usageMonthArrow}>→</Text>
              </TouchableOpacity>
            </View>

            {usageLoading ? (
              <ActivityIndicator style={{ marginTop: 32 }} />
            ) : (
              <>
                {/* 合計 */}
                <View style={s.usageTotalCard}>
                  <Text style={s.usageTotalLabel}>今月の合計</Text>
                  <Text style={s.usageTotalAmount}>{formatCost(usageData?.total_cost ?? 0)} 円</Text>
                </View>

                {/* 前払いポイントの残高（1ポイント=1円）。
                    表示は整数で切り捨て（Math.floor）。多く見せないため、マイナスは -53.99 → -54 と大きい側に寄せる。
                    0以下ならサーバーが会話・読み上げを止めている（docs/pricing-and-cost-model.md 11.3） */}
                {typeof usageData?.balance_jpy === "number" && (
                  <>
                    <View style={s.usageBalanceRow}>
                      <Text style={s.usageBalanceLabel}>ポイント残高</Text>
                      <Text style={[s.usageBalanceValue, usageData.balance_jpy <= 0 && s.usageBalanceEmpty]}>
                        {Math.floor(usageData.balance_jpy).toLocaleString()} 円分
                      </Text>
                    </View>
                    {usageData.balance_jpy <= 0 && (
                      <Text style={s.usageBalanceNotice}>
                        ポイントがなくなりました。会話と読み上げは、ポイントを追加するまで止まっています。
                      </Text>
                    )}
                    {/* 購入導線は Web の案内にとどめる（アプリ内課金のルール。docs/pricing-and-cost-model.md 11.1）。リンクにはしない */}
                    <Text style={s.usageBalanceHint}>
                      ポイントの追加は Web の購入ページ（toytalker.zakicorp.com/buy）から、アプリと同じアカウントでログインして行えます。
                    </Text>
                  </>
                )}

                {/* デバイス別 */}
                {Object.keys(byDevice).length > 0 && (
                  <>
                    <Text style={[s.sectionTitle, { marginTop: 16 }]}>デバイス別</Text>
                    {Object.entries(byDevice).map(([deviceId, info]: [string, any]) => {
                      const isExpanded = expandedDevice === deviceId;
                      return (
                        <TouchableOpacity
                          key={deviceId}
                          style={s.usageApiCard}
                          onPress={() => setExpandedDevice(isExpanded ? null : deviceId)}
                          activeOpacity={0.7}
                        >
                          <View style={s.usageApiHeader}>
                            <Text style={s.usageApiLabel}>{info.device_name || (deviceId === "app" ? "アプリ" : deviceId)}</Text>
                            <Text style={s.usageApiCost}>{formatCost(info.total)} 円</Text>
                          </View>
                          {isExpanded && (
                            <View style={s.usageDailyList}>
                              {API_TYPES.map((t) =>
                                info[t] ? (
                                  <View key={t} style={s.usageDailyRow}>
                                    <Text style={s.usageDailyDate}>{API_LABELS[t] ?? t}</Text>
                                    <Text style={s.usageDailyCost}>{formatCost(info[t])} 円</Text>
                                  </View>
                                ) : null
                              )}
                            </View>
                          )}
                        </TouchableOpacity>
                      );
                    })}
                  </>
                )}

                {/* 日別グラフ */}
                {(() => {
                  const dailyTotals: Record<string, number> = {};
                  for (const apiType of API_TYPES) {
                    for (const d of byApi[apiType]?.daily ?? []) {
                      dailyTotals[d.date] = (dailyTotals[d.date] ?? 0) + (d.cost ?? 0);
                    }
                  }
                  const days = Object.entries(dailyTotals).sort((a, b) => a[0].localeCompare(b[0]));
                  if (days.length === 0) return null;
                  const maxCost = Math.max(...days.map(([, c]) => c), 0.001);
                  return (
                    <>
                      <Text style={[s.sectionTitle, { marginTop: 16 }]}>日別</Text>
                      <View style={s.usageApiCard}>
                        {days.map(([date, cost]) => (
                          <TouchableOpacity key={date} style={s.dailyBarRow} onPress={() => openUsageDetail(date)} activeOpacity={0.7}>
                            <Text style={s.dailyBarDate}>{date.slice(8)}日</Text>
                            <View style={s.dailyBarTrack}>
                              <View style={[s.dailyBarFill, { flex: cost / maxCost }]} />
                              <View style={{ flex: 1 - cost / maxCost }} />
                            </View>
                            <Text style={s.dailyBarCost}>{formatCost(cost)} 円</Text>
                            <Text style={s.chevronSmall}>›</Text>
                          </TouchableOpacity>
                        ))}
                      </View>
                    </>
                  );
                })()}

                {/* API種別カード */}
                <Text style={[s.sectionTitle, { marginTop: 16 }]}>API種別</Text>
                {API_TYPES.map((apiType) => {
                  const data = byApi[apiType];
                  if (!data) return null;
                  const isExpanded = expandedApi === apiType;
                  const dailyMap: Record<string, { cost: number; requests: number }> = {};
                  for (const d of data.daily ?? []) {
                    if (!dailyMap[d.date]) dailyMap[d.date] = { cost: 0, requests: 0 };
                    dailyMap[d.date].cost += d.cost;
                    dailyMap[d.date].requests += d.requests ?? 0;
                  }
                  const dailySorted = Object.entries(dailyMap).sort((a, b) => a[0].localeCompare(b[0]));

                  return (
                    <TouchableOpacity
                      key={apiType}
                      style={s.usageApiCard}
                      onPress={() => setExpandedApi(isExpanded ? null : apiType)}
                      activeOpacity={0.7}
                    >
                      <View style={s.usageApiHeader}>
                        <Text style={s.usageApiLabel}>{API_LABELS[apiType] ?? apiType.toUpperCase()}</Text>
                        <Text style={s.usageApiCost}>{formatCost(data.total)} 円</Text>
                      </View>
                      {isExpanded && dailySorted.length > 0 && (
                        <View style={s.usageDailyList}>
                          {dailySorted.map(([date, info]) => (
                            <View key={date} style={s.usageDailyRow}>
                              <Text style={s.usageDailyDate}>{date.slice(5)}</Text>
                              <Text style={s.usageDailyRequests}>{info.requests}回</Text>
                              <Text style={s.usageDailyCost}>{formatCost(info.cost)} 円</Text>
                            </View>
                          ))}
                        </View>
                      )}
                    </TouchableOpacity>
                  );
                })}

                {/* 為替レート */}
                {rate && (
                  <Text style={s.usageRateText}>
                    {formatRateLabel(rate)}
                  </Text>
                )}

                {usageData?.total_cost === 0 && (
                  <Text style={s.emptyText}>この月の利用データはありません</Text>
                )}
              </>
            )}
          </ScrollView>
        </Animated.View>
      </SafeAreaView>
    );
  }

  // ---- バージョン情報画面 ----
  if (screen === "version") {
    return (
      <SafeAreaView style={s.root}>
        <Animated.View style={[s.flex, { transform: [{ translateX: slideAnim }] }]}>
        <View style={s.header}>
          <TouchableOpacity onPress={() => navigateTo("main", "back")} hitSlop={{ top: 12, bottom: 12, left: 12, right: 24 }}>
            <Text style={s.back}>←</Text>
          </TouchableOpacity>
          <Text style={s.headerTitle}>バージョン情報</Text>
        </View>
        <ScrollView contentContainerStyle={s.wrap}>
          {[
            { ver: "0.8.9", date: "20261114", desc: "ボイスキーホルダーモードを追加（おもちゃに声を入れて、ボタンを押すたびに鳴らす）、おもちゃの音量（小・中・大）と「声で止める」を設定できるように、おもちゃの電池・温度・充電の状態を表示、利用状況の詳細に「読み上げ」を表示、利用料表示のエラーでアプリが終了する問題を修正" },
            { ver: "0.8.8", date: "20261108", desc: "画面を消しても会話が続くように、話し終わりの待ち時間を選べるように、返答の文字を声に合わせて表示して自動でスクロール、ポイント残高の表示、ボイス登録で声の加工と同意の確認を追加" },
            { ver: "0.8.7", date: "20261031", desc: "ログイン機能を追加（Google / Apple）、アプリ名をToyTalkerに変更、音声認識の準備が時間切れで会話が始まらない問題を修正" },
            { ver: "0.8.6", date: "20260913", desc: "料金にTools項目を追加、Cartesiaのクローンボイス作成に対応" },
            { ver: "0.8.5", date: "20260828", desc: "通信が不安定な環境向けに自動リトライ処理を追加" },
            { ver: "0.8.4", date: "20260811", desc: "デフォルトのボイス/LLMをずんだもん/Geminiに設定" },
            { ver: "0.8.3", date: "20260709", desc: "デバイス登録時の挙動を修正、デバイス検索の高速化と設定画面の改善" },
            { ver: "0.8.2", date: "20260624", desc: "入力文字の読み上げ機能を追加" },
            { ver: "0.8.1", date: "20260510", desc: "相槌機能追加、サーチ機能追加（LLM Geminiのみ）、クローンボイス機能追加（β版）、再生⇔録音の切替をスムーズにするよう改修" },
            { ver: "0.8.0", date: "20260426", desc: "ずんだもんボイス等追加、LLM選択機能追加、コストページ追加、STT文字起こし中に途中で切れてしまう問題を改善" },
            { ver: "0.7.1", date: "20260328", desc: "複数デバイスの登録機能追加" },
            { ver: "0.7.0", date: "20260322", desc: "キャラクターシステム追加、会話ログ機能追加、UI刷新" },
            { ver: "0.6.0", date: "20260306", desc: "ボイス追加：ElevenLabs / Fish Audio（※デモ用）" },
            { ver: "0.5.6", date: "20260210", desc: "おもちゃにWIFI設定機能追加" },
            { ver: "0.5.5", date: "20251005", desc: "STT（音声認識）を選択可能にしてリアルタイム表示。スピードも改善" },
            { ver: "0.4.2", date: "20250907", desc: "ボイス追加：Google TTS / Gemini Speech Generation" },
            { ver: "0.3.0", date: "20250901", desc: "マイク機能追加" },
            { ver: "0.2.0", date: "20250831", desc: "会話機能追加。マイクは利用不可" },
            { ver: "0.1.0", date: "20250830", desc: "テストアプリ登録。ホーム/会話/設定画面のみ" },
          ].map((v) => (
            <View key={v.ver} style={s.versionRow}>
              <View style={s.versionBadge}>
                <Text style={s.versionBadgeText}>v{v.ver}</Text>
              </View>
              <View style={{ flex: 1 }}>
                <Text style={s.versionDate}>{v.date}</Text>
                <Text style={s.versionDesc}>{v.desc}</Text>
              </View>
            </View>
          ))}
        </ScrollView>
        </Animated.View>
      </SafeAreaView>
    );
  }

  // ---- STT 選択画面 ----
  if (screen === "stt-select") {
    const STT_OPTIONS = [
      {
        value: "soniox" as const,
        label: "Soniox STT",
        description: "デフォルトで推奨。クラウドベースの高精度な音声認識で多言語に対応。高速なリアルタイム文字起こしができます。",
      },
      {
        value: "local" as const,
        label: "ローカル STT",
        description: "端末内で処理するオフライン音声認識で日本語のみ対応。ネットワーク不要で動作します。",
      },
    ];

    return (
      <SafeAreaView style={s.root}>
        <Animated.View style={[s.flex, { transform: [{ translateX: slideAnim }] }]}>
        <View style={s.header}>
          <TouchableOpacity onPress={() => navigateTo("main", "back")} hitSlop={{ top: 12, bottom: 12, left: 12, right: 24 }}>
            <Text style={s.back}>←</Text>
          </TouchableOpacity>
          <Text style={s.headerTitle}>音声認識</Text>
        </View>
        <ScrollView contentContainerStyle={s.wrap}>
          {STT_OPTIONS.map((opt) => {
            const selected = sttMode === opt.value;
            return (
              <TouchableOpacity
                key={opt.value}
                style={[s.sttOption, selected && s.sttOptionSelected]}
                onPress={() => handleSttChange(opt.value)}
              >
                <View style={s.sttOptionRow}>
                  <View style={[s.radio, selected && s.radioSelected]} />
                  <View style={{ flex: 1 }}>
                    <Text style={[s.sttLabel, selected && s.sttLabelSelected]}>{opt.label}</Text>
                    <Text style={s.sttDesc}>{opt.description}</Text>
                  </View>
                </View>
              </TouchableOpacity>
            );
          })}

          {sttMode === "soniox" && (
            <>
              <Text style={s.sttSectionTitle}>話し終わりの待ち</Text>
              {STT_WAIT_OPTIONS.map((opt) => {
                const selected = sttChoice.wait === opt.value;
                return (
                  <TouchableOpacity
                    key={opt.value}
                    style={[s.sttOption, selected && s.sttOptionSelected]}
                    onPress={() => handleSttChoiceChange({ ...sttChoice, wait: opt.value })}
                  >
                    <View style={s.sttOptionRow}>
                      <View style={[s.radio, selected && s.radioSelected]} />
                      <View style={{ flex: 1 }}>
                        <Text style={[s.sttLabel, selected && s.sttLabelSelected]}>{opt.label}</Text>
                        <Text style={s.sttDesc}>{opt.description}</Text>
                      </View>
                    </View>
                  </TouchableOpacity>
                );
              })}

              <Text style={s.sttSectionTitle}>Soniox のモデル</Text>
              {sttModelOptions(sttOptions).map((opt) => {
                const selected = sttChoice.model === opt.value;
                return (
                  <TouchableOpacity
                    key={opt.value}
                    style={[s.sttOption, selected && s.sttOptionSelected]}
                    onPress={() => handleSttChoiceChange({ ...sttChoice, model: opt.value })}
                  >
                    <View style={s.sttOptionRow}>
                      <View style={[s.radio, selected && s.radioSelected]} />
                      <View style={{ flex: 1 }}>
                        <Text style={[s.sttLabel, selected && s.sttLabelSelected]}>{opt.label}</Text>
                        <Text style={s.sttDesc}>{opt.description}</Text>
                      </View>
                    </View>
                  </TouchableOpacity>
                );
              })}
            </>
          )}
        </ScrollView>
        </Animated.View>
      </SafeAreaView>
    );
  }

  // 自分のカスタムボイス（ZakiCorp / Cartesia）。各プロバイダーの枠の直後に「（カスタム）」として並べる
  const customAsVoice = customVoices
    .filter(v => v.owner_id !== "system")
    .map(v => ({ voice_id: v.voice_id, label: v.label, provider: v.provider ?? "ZakiCorp", vendor_id: v.vendor_id }));
  // 並び順はサーバーが sort_order で決めて返す。アプリは受け取った順にプロバイダーの枠を作り、
  // その直後に自分のカスタムボイスを「（カスタム）」として並べる。新しいプロバイダーはアプリ変更なしで表示される。
  const providerOrder = [...new Set([...voices.map((v) => v.provider), ...customAsVoice.map((v) => v.provider)])];
  const voiceSections: { title: string; data: VoiceItem[] }[] = [];
  for (const provider of providerOrder) {
    const providerVoices = voices.filter((v) => v.provider === provider);
    const providerCustom = customAsVoice.filter((v) => v.provider === provider);
    if (providerVoices.length > 0) voiceSections.push({ title: provider, data: providerVoices });
    if (providerCustom.length > 0) voiceSections.push({ title: `${provider} (Custom)`, data: providerCustom });
  }

  const currentVoiceLabel = () => {
    const v = voices.find((v) => v.voice_id === charVoiceId);
    if (v) return `${v.label} (${v.provider})`;
    const cv = customVoices.find((v) => v.voice_id === charVoiceId);
    if (cv) return `${cv.label} (${cv.provider ?? "ZakiCorp"})`;
    return charVoiceId;
  };

  const currentLlmLabel = () => {
    const l = llms.find((l) => l.llm_id === charLlmId);
    return l ? l.label : charLlmId;
  };

  // ---- LLM選択画面 ----
  if (screen === "llm-select") {
    return (
      <SafeAreaView style={s.root}>
        <Animated.View style={[s.flex, { transform: [{ translateX: slideAnim }] }]}>
          <View style={s.header}>
            <TouchableOpacity onPress={() => navigateTo("character-edit", "back")} hitSlop={{ top: 12, bottom: 12, left: 12, right: 24 }}>
              <Text style={s.back}>←</Text>
            </TouchableOpacity>
            <Text style={s.headerTitle}>LLM選択</Text>
          </View>
          <ScrollView contentContainerStyle={{ padding: 16, gap: 8 }}>
            {llmsLoading ? (
              <ActivityIndicator size="large" color="#007AFF" style={{ marginTop: 24 }} />
            ) : (
              [...new Set(llms.map((l) => l.provider))].map((provider) => (
                <View key={provider}>
                  <Text style={s.listSectionHeader}>{provider}</Text>
                  {llms.filter((l) => l.provider === provider).map((l) => {
                    const selected = l.llm_id === charLlmId;
                    return (
                      <TouchableOpacity
                        key={l.llm_id}
                        style={[s.voiceRow, selected && s.voiceRowSelected]}
                        onPress={() => { setCharLlmId(l.llm_id); navigateTo("character-edit", "back"); }}
                      >
                        <View style={[s.radio, selected && s.radioSelected]} />
                        <Text style={[s.voiceLabel, selected && s.voiceLabelSelected]}>{l.label}</Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              ))
            )}
          </ScrollView>
        </Animated.View>
      </SafeAreaView>
    );
  }

  // ---- ボイス��択画面 ----
  if (screen === "voice-select") {
    return (
      <SafeAreaView style={s.root}>
        <Animated.View style={[s.flex, { transform: [{ translateX: slideAnim }] }]}>
          <View style={s.header}>
            <TouchableOpacity onPress={() => navigateTo("character-edit", "back")} hitSlop={{ top: 12, bottom: 12, left: 12, right: 24 }}>
              <Text style={s.back}>←</Text>
            </TouchableOpacity>
            <Text style={s.headerTitle}>ボイス選択</Text>
          </View>
          <ScrollView contentContainerStyle={{ padding: 16, gap: 8 }}>
            {voiceSections.map((section) => (
              <View key={section.title}>
                <Text style={s.listSectionHeader}>{section.title}</Text>
                {section.data.map((v) => {
                  const selected = v.voice_id === charVoiceId;
                  return (
                    <TouchableOpacity
                      key={v.voice_id}
                      style={[s.voiceRow, selected && s.voiceRowSelected]}
                      onPress={() => { setCharVoiceId(v.voice_id); navigateTo("character-edit", "back"); }}
                    >
                      <View style={[s.radio, selected && s.radioSelected]} />
                      <Text style={[s.voiceLabel, selected && s.voiceLabelSelected]}>{v.label}</Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            ))}
          </ScrollView>
        </Animated.View>
      </SafeAreaView>
    );
  }

  // ---- キャラクター編集画面 ----
  if (screen === "character-edit") {

    return (
      <SafeAreaView style={s.root}>
        <Animated.View style={[s.flex, { transform: [{ translateX: slideAnim }] }]}>
        <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : "height"}>
        <View style={s.header}>
          <TouchableOpacity onPress={() => navigateTo("character-list", "back")} hitSlop={{ top: 12, bottom: 12, left: 12, right: 24 }}>
            <Text style={s.back}>←</Text>
          </TouchableOpacity>
          <Text style={s.headerTitle}>{editingCharacter ? "キャラクター編集" : "キャラクター作成"}</Text>
        </View>
        <ScrollView contentContainerStyle={s.wrap} keyboardShouldPersistTaps="handled">

          <Text style={s.sectionTitle}>テンプレート</Text>
          <View style={s.templateRow}>
            {PERSONALITY_TEMPLATES.map((t) => (
              <TouchableOpacity
                key={t.label}
                style={[s.templateChip, selectedTemplate === t.label && s.templateChipSelected]}
                onPress={() => applyTemplate(t.label, t.prompt)}
              >
                <Text style={[s.templateChipText, selectedTemplate === t.label && s.templateChipTextSelected]}>{t.label}</Text>
              </TouchableOpacity>
            ))}
          </View>

          <Text style={[s.sectionTitle, { marginTop: 16 }]}>名前 *</Text>
          <TextInput style={s.input} value={charName} onChangeText={setCharName} placeholder="例：海賊ジャック" autoCorrect={false} />

          <Text style={[s.sectionTitle, { marginTop: 12 }]}>説明</Text>
          <TextInput style={s.input} value={charDesc} onChangeText={setCharDesc} placeholder="例：勇敢な海賊キャラクター" autoCorrect={false} />

          <Text style={[s.sectionTitle, { marginTop: 12 }]}>性格・口調</Text>
          <TextInput
            style={[s.input, s.inputMultiline]}
            value={charPrompt}
            onChangeText={setCharPrompt}
            placeholder="キャラクターの性格や口調を自由に記述..."
            multiline
            numberOfLines={4}
            autoCorrect={false}
          />

          <Text style={[s.sectionTitle, { marginTop: 16 }]}>ボイス</Text>
          <TouchableOpacity style={s.settingRow} onPress={() => { loadCustomVoices(); navigateTo("voice-select"); }}>
            <Text style={s.settingRowText}>{voicesLoading ? "読み込み中..." : currentVoiceLabel()}</Text>
            <Text style={s.chevron}>›</Text>
          </TouchableOpacity>

          <Text style={[s.sectionTitle, { marginTop: 16 }]}>LLM</Text>
          <TouchableOpacity style={s.settingRow} onPress={() => navigateTo("llm-select")}>
            <Text style={s.settingRowText}>{llmsLoading ? "読み込み中..." : currentLlmLabel()}</Text>
            <Text style={s.chevron}>›</Text>
          </TouchableOpacity>

          <TouchableOpacity style={[s.button, saving && s.buttonDisabled, { marginTop: 32 }]} onPress={saveCharacter} disabled={saving}>
            {saving ? <ActivityIndicator color="#fff" /> : <Text style={s.buttonText}>{editingCharacter ? "保存する" : "作成する"}</Text>}
          </TouchableOpacity>

          {/* 削除ボタン（カスタムキャラの編集時のみ） */}
          {editingCharacter && editingCharacter.owner_id !== "system" && (
            <TouchableOpacity
              style={[s.buttonDanger, { marginTop: 12 }, deletingId === editingCharacter.character_id && s.buttonDisabled]}
              onPress={() => deleteCharacter(editingCharacter.character_id)}
              disabled={deletingId === editingCharacter.character_id}
            >
              {deletingId === editingCharacter.character_id
                ? <ActivityIndicator color="#fff" />
                : <Text style={s.buttonText}>削除する</Text>}
            </TouchableOpacity>
          )}
        </ScrollView>

        </KeyboardAvoidingView>
        </Animated.View>
      </SafeAreaView>
    );
  }

  // ---- キャラクター一覧画面 ----
  if (screen === "character-list") {
    const systemChars = characters.filter((c) => c.owner_id === "system");
    const userChars   = characters.filter((c) => c.owner_id !== "system");

    return (
      <SafeAreaView style={s.root}>
        <Animated.View style={[s.flex, { transform: [{ translateX: slideAnim }] }]}>
        <View style={s.header}>
          <TouchableOpacity onPress={() => navigateTo("main", "back")} hitSlop={{ top: 12, bottom: 12, left: 12, right: 24 }}>
            <Text style={s.back}>←</Text>
          </TouchableOpacity>
          <Text style={s.headerTitle}>キャラクター管理</Text>
        </View>
        <ScrollView contentContainerStyle={s.wrap}>
          {charsLoading ? (
            <ActivityIndicator size="large" color="#007AFF" style={{ marginTop: 24 }} />
          ) : (
            <>
              {systemChars.length > 0 && (
                <>
                  <Text style={s.listSectionHeader}>システム</Text>
                  {systemChars.map((c) => (
                    <View key={c.character_id} style={s.characterCard}>
                      <View style={{ flex: 1 }}>
                        <Text style={s.characterName}>{c.name}</Text>
                        {c.description ? <Text style={s.characterDesc}>{c.description}</Text> : null}
                      </View>
                    </View>
                  ))}
                </>
              )}

              {userChars.length > 0 && (
                <>
                  <Text style={s.listSectionHeader}>カスタム</Text>
                  {userChars.map((c) => (
                    <TouchableOpacity key={c.character_id} style={s.characterCard} onPress={() => openCharacterEdit(c)}>
                      <View style={{ flex: 1 }}>
                        <Text style={s.characterName}>{c.name}</Text>
                        {c.description ? <Text style={s.characterDesc}>{c.description}</Text> : null}
                      </View>
                      <Text style={s.chevron}>›</Text>
                    </TouchableOpacity>
                  ))}
                </>
              )}

              {characters.length === 0 && <Text style={s.emptyText}>キャラクターがありません</Text>}
            </>
          )}

          <TouchableOpacity style={[s.button, { marginTop: 24 }]} onPress={() => openCharacterEdit(null)}>
            <Text style={s.buttonText}>＋ キャラクターを作成</Text>
          </TouchableOpacity>
        </ScrollView>
        </Animated.View>
      </SafeAreaView>
    );
  }

  // ---- アカウント画面（ログイン / ログアウト。docs/auth.md） ----
  if (screen === "account") {
    const providerLabel = (p: string | null) => (p === "Google" ? "Google" : p === "SignInWithApple" ? "Apple" : p ?? "");
    const doSignOut = () => {
      Alert.alert("ログアウトしますか？", "この端末のキャラクター・ログ・デバイスはアカウントに残ります。", [
        { text: "キャンセル", style: "cancel" },
        { text: "ログアウト", style: "destructive", onPress: async () => { setAuthBusy(true); try { await signOut(); } finally { setAuthBusy(false); } } },
      ]);
    };
    return (
      <SafeAreaView style={s.root}>
        <Animated.View style={[s.flex, { transform: [{ translateX: slideAnim }] }]}>
          <View style={s.header}>
            <TouchableOpacity onPress={() => navigateTo("main", "back")} hitSlop={{ top: 12, bottom: 12, left: 12, right: 24 }}>
              <Text style={s.back}>←</Text>
            </TouchableOpacity>
            <Text style={s.headerTitle}>アカウント情報</Text>
          </View>
          <ScrollView contentContainerStyle={s.wrap}>
            {!auth.ready || authBusy ? (
              <ActivityIndicator size="large" color="#007AFF" style={{ marginTop: 24 }} />
            ) : auth.session ? (
              <>
                <Text style={s.sectionTitle}>ログイン中</Text>
                <Text style={s.accountLine}>{auth.session.email ?? "（メールアドレスなし）"}</Text>
                <Text style={s.accountSub}>{providerLabel(auth.session.provider)} でログイン</Text>
                <Text style={s.accountSub}>ID: {ownerId}</Text>
                <TouchableOpacity style={[s.button, s.buttonDanger, { marginTop: 24 }]} onPress={doSignOut}>
                  <Text style={s.buttonText}>ログアウト</Text>
                </TouchableOpacity>
              </>
            ) : (
              <>
                <Text style={s.sectionTitle}>未ログイン</Text>
                <Text style={s.accountSub}>ログインすると、キャラクター・会話ログ・おもちゃの設定が自分のアカウントに結び付き、他の人から見えなくなります。</Text>
                <Text style={s.accountSub}>ID: {ownerId}</Text>
                <View style={{ marginTop: 24 }}>
                  <LoginButtons onSignedIn={(sess) => Alert.alert("ログインしました", sess.email ?? "")} />
                </View>
              </>
            )}
          </ScrollView>
        </Animated.View>
      </SafeAreaView>
    );
  }

  // ---- メイン設定画面 ----
  return (
    <SafeAreaView style={s.root}>
      <Animated.View style={[s.flex, { transform: [{ translateX: slideAnim }] }]}>
        <View style={[s.header, { justifyContent: "space-between" }]}>
          <Text style={s.pageTitle}>設定</Text>
          <TouchableOpacity onPress={() => navigateTo("version")}>
            <Text style={s.versionChip}>Version</Text>
          </TouchableOpacity>
        </View>
        <ScrollView contentContainerStyle={s.wrap}>
          <TouchableOpacity style={s.navRow} onPress={() => navigateTo("account")}>
            <Text style={s.navText}>アカウント情報</Text>
            <Text style={s.navSub}>{auth.session ? (auth.session.email ?? "ログイン中") : "未ログイン"}</Text>
            <Text style={s.chevron}>›</Text>
          </TouchableOpacity>

          <TouchableOpacity style={s.navRow} onPress={() => navigateTo("stt-select")}>
            <Text style={s.navText}>音声認識</Text>
            <Text style={s.chevron}>›</Text>
          </TouchableOpacity>

          <View style={s.navRow}>
            <Text style={s.navText}>相槌（あいづち）</Text>
            <Switch
              value={backchannelEnabled}
              onValueChange={async (val) => {
                setBackchannelEnabled(val);
                await AsyncStorage.setItem("backchannelEnabled", val ? "true" : "false");
              }}
            />
          </View>

          <TouchableOpacity style={s.navRow} onPress={openCharacterList}>
            <Text style={s.navText}>キャラクター管理</Text>
            <Text style={s.chevron}>›</Text>
          </TouchableOpacity>

          <TouchableOpacity style={s.navRow} onPress={openCustomVoiceList}>
            <Text style={s.navText}>カスタムボイス管理</Text>
            <Text style={s.chevron}>›</Text>
          </TouchableOpacity>

          <TouchableOpacity style={s.navRow} onPress={openUsage}>
            <Text style={s.navText}>利用状況</Text>
            <Text style={s.chevron}>›</Text>
          </TouchableOpacity>
        </ScrollView>
      </Animated.View>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  root:                    { flex: 1, backgroundColor: "#fff" },
  flex:                    { flex: 1 },
  wrap:                    { padding: 20, gap: 12 },
  pageTitle:               { fontSize: 20, fontWeight: "700" },
  versionChip:             { fontSize: 13, color: "#007AFF", fontWeight: "600", borderWidth: 1, borderColor: "#007AFF", borderRadius: 12, paddingHorizontal: 10, paddingVertical: 3 },
  // バージョン情報
  versionRow:              { flexDirection: "row", alignItems: "flex-start", gap: 12, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: "#f0f0f0" },
  versionBadge:            { backgroundColor: "#007AFF", paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6, minWidth: 56, alignItems: "center" },
  versionBadgeText:        { color: "#fff", fontSize: 12, fontWeight: "700" },
  versionDate:             { fontSize: 12, color: "#999" },
  versionDesc:             { fontSize: 14, color: "#333", marginTop: 2 },
  // STT選択
  sttOption:               { backgroundColor: "#f9f9f9", padding: 16, borderRadius: 12, borderWidth: 1, borderColor: "#e0e0e0" },
  sttOptionSelected:       { borderColor: "#007AFF", backgroundColor: "#f0f7ff" },
  sttOptionRow:            { flexDirection: "row", alignItems: "flex-start", gap: 12 },
  sttLabel:                { fontSize: 16, fontWeight: "600", color: "#333" },
  sttLabelSelected:        { color: "#007AFF" },
  sttDesc:                 { fontSize: 13, color: "#888", marginTop: 4 },
  sttSectionTitle:         { fontSize: 13, fontWeight: "600", color: "#888", marginTop: 12 },
  // ナビゲーション
  navRow:                  { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 12, paddingHorizontal: 16, backgroundColor: "#f9f9f9", borderRadius: 8, borderWidth: 1, borderColor: "#e0e0e0" },
  navText:                 { fontSize: 16, color: "#333" },
  navSub:                  { fontSize: 12, color: "#999", flex: 1, textAlign: "right", marginRight: 8 },
  // アカウント
  accountLine:             { fontSize: 16, color: "#333" },
  accountSub:              { fontSize: 13, color: "#888", marginTop: 4 },
  chevron:                 { fontSize: 20, color: "#999" },
  // ヘッダー
  header:                  { flexDirection: "row", alignItems: "center", paddingHorizontal: 16, paddingVertical: 8, gap: 12, backgroundColor: "#fff", borderBottomWidth: 1, borderBottomColor: "#e0e0e0" },
  headerTitle:             { fontSize: 18, fontWeight: "600" },
  back:                    { fontSize: 16, color: "#007AFF" },
  // キャラクター一覧
  listSectionHeader:       { fontSize: 13, fontWeight: "700", color: "#555", marginTop: 16, marginBottom: 6 },
  characterCard:           { flexDirection: "row", alignItems: "center", backgroundColor: "#f9f9f9", padding: 14, borderRadius: 10, borderWidth: 1, borderColor: "#e0e0e0", gap: 8 },
  characterName:           { fontSize: 15, fontWeight: "600" },
  characterDesc:           { fontSize: 12, color: "#888", marginTop: 2 },
  editButton:              { paddingHorizontal: 8 },
  editText:                { fontSize: 14, color: "#007AFF" },
  deleteText:              { fontSize: 14, color: "#ff3b30", paddingHorizontal: 8 },
  emptyText:               { fontSize: 15, color: "#999", textAlign: "center", marginTop: 32 },
  // キャラクター編集
  sectionTitle:            { fontSize: 14, fontWeight: "600", color: "#333" },
  templateRow:             { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 8 },
  templateChip:            { paddingVertical: 6, paddingHorizontal: 14, borderRadius: 20, borderWidth: 1, borderColor: "#ccc", backgroundColor: "#f9f9f9" },
  templateChipSelected:    { borderColor: "#007AFF", backgroundColor: "#e8f4ff" },
  templateChipText:        { fontSize: 14, color: "#555" },
  templateChipTextSelected:{ color: "#007AFF", fontWeight: "600" },
  input:                   { backgroundColor: "#fff", padding: 12, borderRadius: 8, borderWidth: 1, borderColor: "#ddd", fontSize: 15, marginTop: 6 },
  inputMultiline:          { height: 100, textAlignVertical: "top" },
  // ボイス選択
  currentVoiceBox:         { backgroundColor: "#f0f7ff", padding: 10, borderRadius: 8, marginTop: 6 },
  currentVoiceText:        { fontSize: 14, color: "#007AFF" },
  voiceRow:                { flexDirection: "row", alignItems: "center", gap: 10, padding: 12, borderRadius: 8, marginBottom: 6, backgroundColor: "#f9f9f9", borderWidth: 1, borderColor: "#e0e0e0" },
  voiceRowSelected:        { borderColor: "#007AFF", backgroundColor: "#f0f7ff" },
  radio:                   { width: 18, height: 18, borderRadius: 9, borderWidth: 2, borderColor: "#ccc" },
  radioSelected:           { borderColor: "#007AFF", backgroundColor: "#007AFF" },
  voiceLabel:              { fontSize: 14, color: "#333" },
  voiceLabelSelected:      { color: "#007AFF", fontWeight: "600" },
  // ボイス選択行
  settingRow:              { flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: 14, backgroundColor: "#f9f9f9", borderRadius: 10, borderWidth: 1, borderColor: "#e0e0e0", marginTop: 6 },
  settingRowText:          { fontSize: 15, color: "#333" },
  // ボタン
  button:                  { backgroundColor: "#007AFF", padding: 16, borderRadius: 12, alignItems: "center" },
  buttonDanger:            { backgroundColor: "#ff3b30", padding: 16, borderRadius: 12, alignItems: "center" },
  buttonDisabled:          { backgroundColor: "#999" },
  buttonText:              { color: "#fff", fontSize: 16, fontWeight: "600" },
  // 利用状況
  usageMonthRow:           { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 24, paddingVertical: 8 },
  usageMonthArrow:         { fontSize: 18, color: "#007AFF", fontWeight: "600", paddingHorizontal: 8 },
  usageMonthText:          { fontSize: 18, fontWeight: "700", color: "#333" },
  usageTotalCard:          { backgroundColor: "#f0f7ff", padding: 20, borderRadius: 12, alignItems: "center", borderWidth: 1, borderColor: "#007AFF" },
  usageTotalLabel:         { fontSize: 14, color: "#666" },
  usageTotalAmount:        { fontSize: 32, fontWeight: "800", color: "#007AFF", marginTop: 4 },
  usageBalanceRow:         { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginTop: 12, paddingHorizontal: 4 },
  usageBalanceLabel:       { fontSize: 14, color: "#666" },
  usageBalanceValue:       { fontSize: 16, fontWeight: "700", color: "#333" },
  usageBalanceEmpty:       { color: "#D32F2F" },
  usageBalanceNotice:      { fontSize: 13, color: "#D32F2F", marginTop: 6, paddingHorizontal: 4 },
  usageBalanceHint:        { fontSize: 12, color: "#888", marginTop: 6, paddingHorizontal: 4 },
  usageApiCard:            { backgroundColor: "#f9f9f9", padding: 14, borderRadius: 10, borderWidth: 1, borderColor: "#e0e0e0" },
  usageApiHeader:          { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  usageApiLabel:           { fontSize: 15, fontWeight: "600", color: "#333" },
  usageApiCost:            { fontSize: 15, fontWeight: "700", color: "#007AFF" },
  usageDailyList:          { marginTop: 10, borderTopWidth: 1, borderTopColor: "#e0e0e0", paddingTop: 8 },
  usageDailyRow:           { flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingVertical: 4 },
  usageDailyDate:          { fontSize: 13, color: "#666", flex: 1 },
  usageDailyRequests:      { fontSize: 13, color: "#999", marginRight: 12 },
  usageDailyCost:          { fontSize: 13, fontWeight: "600", color: "#333" },
  usageRateText:           { fontSize: 12, color: "#999", textAlign: "center", marginTop: 16 },
  usageDailyDateLink:      { fontSize: 13, color: "#007AFF", flex: 1 },
  chevronSmall:            { fontSize: 14, color: "#999", marginLeft: 4 },
  dailyBarRow:             { flexDirection: "row", alignItems: "center", paddingVertical: 5 },
  dailyBarDate:            { fontSize: 12, color: "#666", width: 32, textAlign: "right", marginRight: 8 },
  dailyBarTrack:           { flex: 1, flexDirection: "row", height: 14, borderRadius: 7, backgroundColor: "#f0f0f0", overflow: "hidden" },
  dailyBarFill:            { backgroundColor: "#007AFF", borderRadius: 7 },
  dailyBarCost:            { fontSize: 12, color: "#007AFF", width: 58, textAlign: "right", marginLeft: 6 },
  // 利用状況詳細
  detailCard:              { backgroundColor: "#f9f9f9", padding: 14, borderRadius: 10, borderWidth: 1, borderColor: "#e0e0e0" },
  detailTime:              { fontSize: 14, fontWeight: "700", color: "#333" },
  detailMeta:              { fontSize: 11, color: "#999", backgroundColor: "#f0f0f0", paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4, overflow: "hidden" },
  detailUserMsg:           { fontSize: 13, color: "#666", marginTop: 4, fontStyle: "italic" },
  detailCostList:          { marginTop: 8, gap: 4 },
  detailCostRow:           { flexDirection: "row", alignItems: "center" },
  detailCostLabel:         { fontSize: 12, fontWeight: "600", color: "#555", width: 32 },
  detailCostSub:           { fontSize: 11, color: "#999", flex: 1 },
  detailCostValue:         { fontSize: 13, fontWeight: "600", color: "#333" },
  detailTotalRow:          { flexDirection: "row", justifyContent: "space-between", marginTop: 8, paddingTop: 8, borderTopWidth: 1, borderTopColor: "#e0e0e0" },
  detailTotalLabel:        { fontSize: 13, fontWeight: "600", color: "#333" },
  detailTotalValue:        { fontSize: 14, fontWeight: "700", color: "#007AFF" },
  // 円グラフ凡例
  legendRow:               { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 8, marginTop: 12 },
  legendItem:              { flexDirection: "row", alignItems: "center", gap: 4 },
  legendDot:               { width: 10, height: 10, borderRadius: 5 },
  legendText:              { fontSize: 11, color: "#666" },
});
