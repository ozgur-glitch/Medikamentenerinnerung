import React, { useState, useEffect, useRef } from 'react';
import {
  StyleSheet,
  Text,
  View,
  Image,
  TouchableOpacity,
  FlatList,
  TextInput,
  Modal,
  Alert,
  SafeAreaView,
  StatusBar,
  Platform,
  Switch,
  ScrollView,
  AppState
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

// Sichere Imports mit Fallbacks für Expo Go / Native Module
let Notifications = null;
let DocumentPicker = null;
let FileSystem = null;
let Sharing = null;

try {
  Notifications = require('expo-notifications');
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowAlert: true,
      shouldPlaySound: true,
      shouldSetBadge: true,
    }),
  });
} catch (e) {
  console.log('expo-notifications nicht verfügbar:', e.message);
}

try {
  DocumentPicker = require('expo-document-picker');
} catch (e) {
  console.log('expo-document-picker nicht verfügbar:', e.message);
}

try {
  FileSystem = require('expo-file-system');
} catch (e) {
  console.log('expo-file-system nicht verfügbar:', e.message);
}

try {
  Sharing = require('expo-sharing');
} catch (e) {
  console.log('expo-sharing nicht verfügbar:', e.message);
}

const STORAGE_KEY_MEDS = '@meds_data_v1';
const STORAGE_KEY_LOGS = '@meds_logs_v1';
const STORAGE_KEY_BP = '@bp_logs_v1';
const STORAGE_KEY_THEME = '@meds_theme_v1';
const MED_CHANNEL_ID = 'med_alarms_v2';

export default function App() {
  const [meds, setMeds] = useState([]);
  const [logs, setLogs] = useState([]);
  const [bpLogs, setBpLogs] = useState([]);
  const [isDarkMode, setIsDarkMode] = useState(false);
  const [activeTab, setActiveTab] = useState('MEDS'); // 'MEDS', 'STATS', 'BP', 'INFO'
  const [isGuideExpanded, setIsGuideExpanded] = useState(false);

  // Locks gegen paralleles Neuplanen und doppelte Response-Verarbeitung
  const reschedulingIdsRef = useRef(new Set());
  const isRefreshingAllRef = useRef(false);
  const handledResponseIdsRef = useRef(new Set());

  // Refs für automatischen Fokus-Wechsel bei Enter/OK
  const medDosageRef = useRef(null);
  const medTimeRef = useRef(null);
  const medNotesRef = useRef(null);

  const bpDiastolicRef = useRef(null);
  const bpPulseRef = useRef(null);
  const bpNotesRef = useRef(null);

  const logTimeRef = useRef(null);

  // Modals
  const [modalVisible, setModalVisible] = useState(false);
  const [editingMedId, setEditingMedId] = useState(null);
  const [backupModalVisible, setBackupModalVisible] = useState(false);
  const [snoozeModalVisible, setSnoozeModalVisible] = useState(false);
  const [selectedMedForSnooze, setSelectedMedForSnooze] = useState(null);
  const [customSnoozeMinutes, setCustomSnoozeMinutes] = useState('');
  const [rawJsonText, setRawJsonText] = useState('');

  // Historie-Bearbeitungs-State
  const [logModalVisible, setLogModalVisible] = useState(false);
  const [editingLogId, setEditingLogId] = useState(null);
  const [logTitle, setLogTitle] = useState('');
  const [logTime, setLogTime] = useState('');
  const [logStatus, setLogStatus] = useState('EINGENOMMEN');

  // Formular-Zustand für Medikamente
  const [title, setTitle] = useState('');
  const [dosage, setDosage] = useState('');
  const [time, setTime] = useState('08:00');
  const [notes, setNotes] = useState('');

  // Formular-Zustand für Blutdruck
  const [bpModalVisible, setBpModalVisible] = useState(false);
  const [systolic, setSystolic] = useState('');
  const [diastolic, setDiastolic] = useState('');
  const [pulse, setPulse] = useState('');
  const [bpNotes, setBpNotes] = useState('');

  const lastNotificationResponse = Notifications?.useLastNotificationResponse
    ? Notifications.useLastNotificationResponse()
    : null;

  useEffect(() => {
    const init = async () => {
      await ensureNotificationSetup();
      await loadData();
    };
    init();

    const cleanupListeners = attachNotificationListeners();
    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        refreshAllActiveSchedules();
      }
    });

    return () => {
      if (typeof cleanupListeners === 'function') cleanupListeners();
      appStateSub?.remove();
    };
  }, []);

  useEffect(() => {
    if (lastNotificationResponse) {
      handleNotificationAction(lastNotificationResponse);
    }
  }, [lastNotificationResponse]);

  const normalizeTimeString = (rawTime) => {
    const cleaned = (rawTime || '').replace(/[^0-9]/g, '');
    if (cleaned.length >= 3) {
      const h = parseInt(cleaned.slice(0, 2), 10);
      const m = parseInt(cleaned.slice(2, 4), 10);
      const safeH = Number.isFinite(h) ? Math.min(Math.max(h, 0), 23) : 8;
      const safeM = Number.isFinite(m) ? Math.min(Math.max(m, 0), 59) : 0;
      return `${String(safeH).padStart(2, '0')}:${String(safeM).padStart(2, '0')}`;
    }
    return '08:00';
  };

  const getNextOccurrenceDate = (timeStr) => {
    const normalized = normalizeTimeString(timeStr);
    const [hours, minutes] = normalized.split(':').map(Number);
    const now = new Date();
    const target = new Date(now);
    target.setHours(hours, minutes, 0, 0);

    if (target.getTime() <= now.getTime() + 10000) {
      target.setDate(target.getDate() + 1);
    }
    return target;
  };

  const getTomorrowOccurrenceDate = (timeStr) => {
    const normalized = normalizeTimeString(timeStr);
    const [hours, minutes] = normalized.split(':').map(Number);
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(hours, minutes, 0, 0);
    return tomorrow;
  };

  const isSameCalendarDay = (a, b) => {
    const da = new Date(a);
    const db = new Date(b);
    return (
      da.getFullYear() === db.getFullYear() &&
      da.getMonth() === db.getMonth() &&
      da.getDate() === db.getDate()
    );
  };

  const handleTimeChange = (text) => {
    let cleaned = text.replace(/[^0-9]/g, '');
    if (cleaned.length > 4) cleaned = cleaned.slice(0, 4);

    if (cleaned.length >= 3) {
      setTime(`${cleaned.slice(0, 2)}:${cleaned.slice(2)}`);
    } else {
      setTime(cleaned);
    }
  };

  const ensureNotificationSetup = async () => {
    if (!Notifications) return false;
    try {
      if (Platform.OS === 'android' && Notifications.setNotificationChannelAsync) {
        const importance =
          Notifications.AndroidImportance?.MAX ?? Notifications.AndroidImportance?.HIGH ?? 4;
        await Notifications.setNotificationChannelAsync(MED_CHANNEL_ID, {
          name: 'Medikamenten-Erinnerungen',
          importance,
          sound: true,
          vibrationPattern: [0, 250, 250, 250],
          lockscreenVisibility: Notifications.AndroidNotificationVisibility?.PUBLIC ?? 1,
        });
      }

      if (Notifications.setNotificationCategoryAsync) {
        await Notifications.setNotificationCategoryAsync('med_actions', [
          {
            identifier: 'ACTION_TAKEN',
            buttonTitle: '✅ Nehmen',
            options: { opensAppToForeground: false },
          },
          {
            identifier: 'ACTION_SNOOZE_30',
            buttonTitle: '⏱️ Später (+30 Min)',
            options: { opensAppToForeground: false },
          },
          {
            identifier: 'ACTION_SKIP',
            buttonTitle: '⏭️ Überspringen',
            options: { opensAppToForeground: false },
          },
        ]);
      }

      if (Notifications.getPermissionsAsync && Notifications.requestPermissionsAsync) {
        const perm = await Notifications.getPermissionsAsync();
        if (perm.status !== 'granted') {
          const req = await Notifications.requestPermissionsAsync();
          return req.status === 'granted';
        }
      }
      return true;
    } catch (e) {
      console.log('Fehler beim Setup der Benachrichtigungen:', e);
      return false;
    }
  };

  const attachNotificationListeners = () => {
    if (!Notifications) return null;
    const subs = [];

    try {
      if (Notifications.addNotificationResponseReceivedListener) {
        const respSub = Notifications.addNotificationResponseReceivedListener((response) => {
          handleNotificationAction(response);
        });
        subs.push(respSub);
      }

      if (Notifications.addNotificationReceivedListener) {
        const recvSub = Notifications.addNotificationReceivedListener(async (notification) => {
          const data = notification?.request?.content?.data;
          if (data?.medId && !data?.isSnooze) {
            await rescheduleSingleMedById(data.medId);
          }
        });
        subs.push(recvSub);
      }
    } catch (e) {
      console.log('Fehler beim Registrieren der Listener:', e);
    }

    return () => {
      subs.forEach((s) => {
        if (s && typeof s.remove === 'function') {
          s.remove();
        }
      });
    };
  };

  const cancelAllForMedId = async (medId, fallbackNotifId = null) => {
    if (!Notifications) return;
    try {
      if (Notifications.getAllScheduledNotificationsAsync && Notifications.cancelScheduledNotificationAsync) {
        const scheduled = await Notifications.getAllScheduledNotificationsAsync();
        for (const item of scheduled) {
          const itemData = item?.content?.data;
          const matchesMed = itemData?.medId === medId && !itemData?.isSnooze;
          const matchesFallback = fallbackNotifId && item.identifier === fallbackNotifId;
          if (matchesMed || matchesFallback) {
            await Notifications.cancelScheduledNotificationAsync(item.identifier);
          }
        }
      } else if (fallbackNotifId) {
        await cancelNotification(fallbackNotifId);
      }
    } catch (e) {
      console.log('Fehler beim Bereinigen der Medikamenten-Alarme:', e);
    }
  };

  const rescheduleSingleMedById = async (medId) => {
    if (!medId || isRefreshingAllRef.current || reschedulingIdsRef.current.has(medId)) return;
    reschedulingIdsRef.current.add(medId);
    try {
      const storedMeds = await AsyncStorage.getItem(STORAGE_KEY_MEDS);
      const currentMeds = storedMeds ? JSON.parse(storedMeds) : [];
      const target = currentMeds.find((m) => m.id === medId);
      if (!target || !target.active) return;

      await cancelAllForMedId(medId, target.notificationId);

      const nextId = await scheduleNotification(target, { silentOnPermissionError: true });
      const updated = currentMeds.map((m) =>
        m.id === medId ? { ...m, notificationId: nextId } : m
      );
      await AsyncStorage.setItem(STORAGE_KEY_MEDS, JSON.stringify(updated));
      setMeds(updated);
    } catch (e) {
      console.log('Fehler beim Neuplanen der Erinnerung:', e);
    } finally {
      reschedulingIdsRef.current.delete(medId);
    }
  };

  const advanceMedAlarmToTomorrow = async (med) => {
    if (!med || !med.active) return;
    try {
      const tomorrowDate = getTomorrowOccurrenceDate(med.time);
      const nextId = await scheduleNotification(med, {
        overrideDate: tomorrowDate,
        silentOnPermissionError: true,
      });

      const storedMeds = await AsyncStorage.getItem(STORAGE_KEY_MEDS);
      const currentMeds = storedMeds ? JSON.parse(storedMeds) : [];
      const updatedMeds = currentMeds.map((m) =>
        m.id === med.id ? { ...m, notificationId: nextId } : m
      );
      await AsyncStorage.setItem(STORAGE_KEY_MEDS, JSON.stringify(updatedMeds));
      setMeds(updatedMeds);
    } catch (e) {
      console.log('Fehler beim Verschieben auf morgen:', e);
    }
  };

  const refreshAllActiveSchedules = async () => {
    if (!Notifications || !Notifications.getAllScheduledNotificationsAsync) return;
    if (isRefreshingAllRef.current) return;
    isRefreshingAllRef.current = true;
    try {
      const storedMeds = await AsyncStorage.getItem(STORAGE_KEY_MEDS);
      const currentMeds = storedMeds ? JSON.parse(storedMeds) : [];

      const storedLogs = await AsyncStorage.getItem(STORAGE_KEY_LOGS);
      const currentLogs = storedLogs ? JSON.parse(storedLogs) : [];
      const now = new Date();

      const scheduledList = await Notifications.getAllScheduledNotificationsAsync();
      const activeMedsById = new Map(currentMeds.map((m) => [m.id, m]));
      const seenMedIds = new Set();

      // Doppelte, verwaiste oder inaktive geplante Alarme entfernen
      for (const item of scheduledList) {
        const itemData = item?.content?.data;
        if (itemData?.isSnooze) continue;

        const medId = itemData?.medId;
        const matchedMed = medId ? activeMedsById.get(medId) : null;

        if (!matchedMed || !matchedMed.active || seenMedIds.has(medId)) {
          if (Notifications.cancelScheduledNotificationAsync && item.identifier) {
            await Notifications.cancelScheduledNotificationAsync(item.identifier);
          }
        } else {
          seenMedIds.add(medId);
        }
      }

      if (!currentMeds.length) return;

      const remainingScheduled = await Notifications.getAllScheduledNotificationsAsync();
      const remainingByMedId = new Map();
      for (const n of remainingScheduled) {
        const mId = n?.content?.data?.medId;
        if (mId && !n?.content?.data?.isSnooze && !remainingByMedId.has(mId)) {
          remainingByMedId.set(mId, n.identifier);
        }
      }

      let changed = false;
      const updatedMeds = await Promise.all(
        currentMeds.map(async (med) => {
          if (!med.active) {
            if (med.notificationId) {
              changed = true;
              return { ...med, notificationId: null };
            }
            return med;
          }

          const alreadyHandledToday = currentLogs.some(
            (l) =>
              l.medId === med.id &&
              (l.status === 'EINGENOMMEN' || l.status === 'ÜBERSPRUNGEN') &&
              l.timestamp &&
              isSameCalendarDay(l.timestamp, now)
          );

          const existingId = remainingByMedId.get(med.id);
          if (existingId) {
            if (alreadyHandledToday) {
              const triggerDate = remainingScheduled.find((n) => n.identifier === existingId)?.trigger?.date;
              if (!triggerDate || isSameCalendarDay(triggerDate, now)) {
                const tomorrowId = await scheduleNotification(med, {
                  overrideDate: getTomorrowOccurrenceDate(med.time),
                  silentOnPermissionError: true,
                });
                changed = true;
                return { ...med, notificationId: tomorrowId };
              }
            }
            if (med.notificationId !== existingId) {
              changed = true;
              return { ...med, notificationId: existingId };
            }
            return med;
          }

          const overrideDate = alreadyHandledToday ? getTomorrowOccurrenceDate(med.time) : null;
          const newId = await scheduleNotification(med, {
            overrideDate,
            silentOnPermissionError: true,
          });
          changed = true;
          return { ...med, notificationId: newId };
        })
      );

      if (changed) {
        await AsyncStorage.setItem(STORAGE_KEY_MEDS, JSON.stringify(updatedMeds));
        setMeds(updatedMeds);
      }
    } catch (e) {
      console.log('Fehler beim Aktualisieren der Zeitpläne:', e);
    } finally {
      isRefreshingAllRef.current = false;
    }
  };

  const handleNotificationAction = async (response) => {
    const actionId = response?.actionIdentifier;
    if (!actionId || (Notifications && actionId === Notifications.DEFAULT_ACTION_IDENTIFIER)) return;

    const notification = response?.notification;
    const responseKey = `${notification?.request?.identifier || ''}::${actionId}`;
    if (handledResponseIdsRef.current.has(responseKey)) return;
    handledResponseIdsRef.current.add(responseKey);

    const notificationData = notification?.request?.content?.data;
    const medId = notificationData?.medId;

    if (Notifications) {
      try {
        if (notification?.request?.identifier && Notifications.dismissNotificationAsync) {
          await Notifications.dismissNotificationAsync(notification.request.identifier);
        }
        if (Notifications.dismissAllNotificationsAsync) {
          await Notifications.dismissAllNotificationsAsync();
        }
      } catch (e) {
        console.log('Fehler beim Schließen der Benachrichtigung:', e);
      }
    }

    if (!medId) return;

    try {
      const storedMeds = await AsyncStorage.getItem(STORAGE_KEY_MEDS);
      const currentMeds = storedMeds ? JSON.parse(storedMeds) : [];
      const targetMed = currentMeds.find((m) => m.id === medId);

      if (!targetMed) return;

      const storedLogs = await AsyncStorage.getItem(STORAGE_KEY_LOGS);
      const currentLogs = storedLogs ? JSON.parse(storedLogs) : [];

      if (actionId === 'ACTION_TAKEN') {
        const newLog = {
          id: Date.now().toString(),
          medId: targetMed.id,
          title: targetMed.title,
          dosage: targetMed.dosage,
          scheduledTime: targetMed.time,
          status: 'EINGENOMMEN',
          timestamp: new Date().toISOString(),
        };
        const updatedLogs = [newLog, ...currentLogs];
        await AsyncStorage.setItem(STORAGE_KEY_LOGS, JSON.stringify(updatedLogs));
        setLogs(updatedLogs);
        await advanceMedAlarmToTomorrow(targetMed);
      } else if (actionId === 'ACTION_SNOOZE_30') {
        await executeSnooze(targetMed, 30);
      } else if (actionId === 'ACTION_SKIP') {
        const newLog = {
          id: Date.now().toString(),
          medId: targetMed.id,
          title: targetMed.title,
          dosage: targetMed.dosage,
          scheduledTime: targetMed.time,
          status: 'ÜBERSPRUNGEN',
          timestamp: new Date().toISOString(),
        };
        const updatedLogs = [newLog, ...currentLogs];
        await AsyncStorage.setItem(STORAGE_KEY_LOGS, JSON.stringify(updatedLogs));
        setLogs(updatedLogs);
        await advanceMedAlarmToTomorrow(targetMed);
      }
    } catch (e) {
      console.log('Fehler bei Verarbeitung der Push-Aktion:', e);
    }
  };

  const executeSnooze = async (med, minutes) => {
    if (!med || !Notifications || !Notifications.scheduleNotificationAsync) return;
    try {
      await ensureNotificationSetup();
      if (Notifications.dismissAllNotificationsAsync) {
        await Notifications.dismissAllNotificationsAsync();
      }

      const seconds = Math.max(1, minutes * 60);
      const trigger = Notifications.SchedulableTriggerInputTypes?.TIME_INTERVAL
        ? {
            type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
            seconds,
            repeats: false,
            ...(Platform.OS === 'android' ? { channelId: MED_CHANNEL_ID } : {}),
          }
        : { seconds };

      await Notifications.scheduleNotificationAsync({
        content: {
          title: `⏰ VERZÖGERTER ALARM: ${med.title}`,
          body: `Erinnerung um ${minutes} Minuten verzögert. Dosis: ${med.dosage}`,
          sound: true,
          categoryIdentifier: 'med_actions',
          ...(Platform.OS === 'android' ? { channelId: MED_CHANNEL_ID } : {}),
          data: { medId: med.id, medTitle: med.title, isSnooze: true },
        },
        trigger,
      });
      Alert.alert('⏳ SCHLUMMERN AKTIV', `Erinnerung für ${med.title} um ${minutes} Minuten verschoben.`);
    } catch (e) {
      console.log('Fehler beim Schlummern:', e);
      Alert.alert('⚠️ FEHLER', 'Verzögerte Erinnerung konnte nicht geplant werden.');
    }
  };

  const handleCustomSnoozeSubmit = () => {
    const mins = parseInt(customSnoozeMinutes, 10);
    if (isNaN(mins) || mins <= 0) {
      Alert.alert('⚠️ FEHLER', 'Bitte gib eine gültige Minutenanzahl ein.');
      return;
    }
    if (selectedMedForSnooze) {
      executeSnooze(selectedMedForSnooze, mins);
    }
    setCustomSnoozeMinutes('');
    setSnoozeModalVisible(false);
    setSelectedMedForSnooze(null);
  };

  const loadData = async () => {
    try {
      const storedMeds = await AsyncStorage.getItem(STORAGE_KEY_MEDS);
      const storedLogs = await AsyncStorage.getItem(STORAGE_KEY_LOGS);
      const storedBpLogs = await AsyncStorage.getItem(STORAGE_KEY_BP);
      const storedTheme = await AsyncStorage.getItem(STORAGE_KEY_THEME);

      const parsedMeds = storedMeds ? JSON.parse(storedMeds) : [];
      setMeds(parsedMeds);
      if (storedLogs) setLogs(JSON.parse(storedLogs));
      if (storedBpLogs) setBpLogs(JSON.parse(storedBpLogs));
      if (storedTheme !== null) setIsDarkMode(JSON.parse(storedTheme));

      await refreshAllActiveSchedules();
    } catch (e) {
      Alert.alert('⚠️ Fehler', 'Daten konnten nicht geladen werden.');
    }
  };

  const saveData = async (newMeds, newLogs, newBpLogs = bpLogs) => {
    try {
      await AsyncStorage.setItem(STORAGE_KEY_MEDS, JSON.stringify(newMeds));
      await AsyncStorage.setItem(STORAGE_KEY_LOGS, JSON.stringify(newLogs));
      await AsyncStorage.setItem(STORAGE_KEY_BP, JSON.stringify(newBpLogs));
    } catch (e) {
      Alert.alert('⚠️ Fehler', 'Speichern fehlgeschlagen.');
    }
  };

  const toggleTheme = async (value) => {
    setIsDarkMode(value);
    try {
      await AsyncStorage.setItem(STORAGE_KEY_THEME, JSON.stringify(value));
    } catch (e) {
      console.log('Fehler beim Speichern des Themes:', e);
    }
  };

  const scheduleNotification = async (med, options = {}) => {
    if (!Notifications || !Notifications.scheduleNotificationAsync) return null;
    try {
      const granted = await ensureNotificationSetup();
      if (!granted && !options.silentOnPermissionError) {
        Alert.alert(
          '🔔 BENACHRICHTIGUNGEN DEAKTIVIERT',
          'Bitte erlaube Benachrichtigungen für die App in den Android-Einstellungen, damit Erinnerungen erscheinen.'
        );
        return null;
      }

      await cancelAllForMedId(med.id, med.notificationId);

      const nextOccurrence = options.overrideDate || getNextOccurrenceDate(med.time);
      const trigger = Notifications.SchedulableTriggerInputTypes?.DATE
        ? {
            type: Notifications.SchedulableTriggerInputTypes.DATE,
            date: nextOccurrence,
            ...(Platform.OS === 'android' ? { channelId: MED_CHANNEL_ID } : {}),
          }
        : nextOccurrence;

      const requestPayload = {
        content: {
          title: `⚡ MEDIKAMENTEN-ALARM: ${med.title}`,
          body: `Dosis: ${med.dosage} ${med.notes ? '| ' + med.notes : ''}`,
          sound: true,
          categoryIdentifier: 'med_actions',
          ...(Platform.OS === 'android' ? { channelId: MED_CHANNEL_ID } : {}),
          data: { medId: med.id, medTitle: med.title, isSnooze: false },
        },
        trigger,
      };

      const notifId = await Notifications.scheduleNotificationAsync(requestPayload);
      return notifId;
    } catch (e) {
      console.log('Fehler beim Planen der Benachrichtigung:', e);
      if (!options.silentOnPermissionError) {
        Alert.alert(
          '⚠️ ERINNERUNG NICHT GEPLANT',
          'Die Erinnerung konnte nicht geplant werden. Prüfe die Benachrichtigungsrechte und Uhrzeit (HH:MM).'
        );
      }
      return null;
    }
  };

  const cancelNotification = async (notifId) => {
    if (!Notifications || !Notifications.cancelScheduledNotificationAsync || !notifId) return;
    try {
      await Notifications.cancelScheduledNotificationAsync(notifId);
    } catch (e) {
      console.log('Fehler beim Löschen der Benachrichtigung:', e);
    }
  };

  const saveMedicationForm = async () => {
    if (!title.trim()) {
      Alert.alert('⚠️ Fehler', 'Bitte gib einen Namen für das Medikament ein.');
      return;
    }

    const formattedTime = normalizeTimeString(time);

    if (editingMedId) {
      const target = meds.find((m) => m.id === editingMedId);
      await cancelAllForMedId(editingMedId, target?.notificationId);

      const updatedMed = {
        id: editingMedId,
        title: title.trim(),
        dosage: dosage.trim() || '1 Dosis',
        time: formattedTime,
        notes: notes.trim(),
        active: target ? target.active : true,
        notificationId: null
      };

      if (updatedMed.active) {
        updatedMed.notificationId = await scheduleNotification(updatedMed);
      }

      const updatedMeds = meds.map((m) => (m.id === editingMedId ? updatedMed : m));
      setMeds(updatedMeds);
      await saveData(updatedMeds, logs);
    } else {
      const newMed = {
        id: Date.now().toString(),
        title: title.trim(),
        dosage: dosage.trim() || '1 Dosis',
        time: formattedTime,
        notes: notes.trim(),
        active: true,
        notificationId: null
      };

      const notifId = await scheduleNotification(newMed);
      newMed.notificationId = notifId;

      const updatedMeds = [...meds, newMed];
      setMeds(updatedMeds);
      await saveData(updatedMeds, logs);
    }

    setTitle('');
    setDosage('');
    setTime('08:00');
    setNotes('');
    setEditingMedId(null);
    setModalVisible(false);
  };

  const openEditModal = (med) => {
    setEditingMedId(med.id);
    setTitle(med.title);
    setDosage(med.dosage);
    setTime(med.time);
    setNotes(med.notes || '');
    setModalVisible(true);
  };

  const openNewModal = () => {
    setEditingMedId(null);
    setTitle('');
    setDosage('');
    setTime('08:00');
    setNotes('');
    setModalVisible(true);
  };

  const toggleMedication = async (id) => {
    const updatedMeds = await Promise.all(
      meds.map(async (med) => {
        if (med.id === id) {
          const nextState = !med.active;
          let notifId = med.notificationId;
          if (nextState) {
            await cancelAllForMedId(med.id, med.notificationId);
            notifId = await scheduleNotification(med);
          } else {
            await cancelAllForMedId(med.id, med.notificationId);
            notifId = null;
          }
          return { ...med, active: nextState, notificationId: notifId };
        }
        return med;
      })
    );
    setMeds(updatedMeds);
    await saveData(updatedMeds, logs);
  };

  const deleteMedication = (id) => {
    Alert.alert(
      '🗑️ BESTÄTIGUNG',
      'Möchtest du dieses Medikament wirklich löschen?',
      [
        { text: '❌ Abbrechen', style: 'cancel' },
        {
          text: '🗑️ Löschen',
          style: 'destructive',
          onPress: async () => {
            const target = meds.find((m) => m.id === id);
            await cancelAllForMedId(id, target?.notificationId);
            const updatedMeds = meds.filter((m) => m.id !== id);
            setMeds(updatedMeds);
            await saveData(updatedMeds, logs);
          },
        },
      ]
    );
  };

  const markAsTaken = async (med) => {
    if (Notifications && Notifications.dismissAllNotificationsAsync) {
      try {
        await Notifications.dismissAllNotificationsAsync();
      } catch (e) {}
    }
    const newLog = {
      id: Date.now().toString(),
      medId: med.id,
      title: med.title,
      dosage: med.dosage,
      scheduledTime: med.time,
      status: 'EINGENOMMEN',
      timestamp: new Date().toISOString(),
    };
    const updatedLogs = [newLog, ...logs];
    setLogs(updatedLogs);
    await saveData(meds, updatedLogs);
    await advanceMedAlarmToTomorrow(med);
    Alert.alert('✅ PROTOKOLLIERT', `${med.title} wurde als eingenommen markiert. Heutiger Alarm auf morgen verschoben.`);
  };

  const skipMedication = (med) => {
    Alert.alert(
      '⏭️ DOSIS ÜBERSPRINGEN',
      `Möchtest du die Dosis für ${med.title} überspringen?`,
      [
        { text: '❌ Abbrechen', style: 'cancel' },
        {
          text: '⏭️ Überspringen',
          onPress: async () => {
            if (Notifications && Notifications.dismissAllNotificationsAsync) {
              try {
                await Notifications.dismissAllNotificationsAsync();
              } catch (e) {}
            }
            const newLog = {
              id: Date.now().toString(),
              medId: med.id,
              title: med.title,
              dosage: med.dosage,
              scheduledTime: med.time,
              status: 'ÜBERSPRUNGEN',
              timestamp: new Date().toISOString(),
            };
            const updatedLogs = [newLog, ...logs];
            setLogs(updatedLogs);
            await saveData(meds, updatedLogs);
            await advanceMedAlarmToTomorrow(med);
            Alert.alert('⏭️ ÜBERSPRUNGEN', `Die Dosis für ${med.title} wurde übersprungen. Heutiger Alarm auf morgen verschoben.`);
          },
        },
      ]
    );
  };

  const openEditLogModal = (log) => {
    setEditingLogId(log.id);
    setLogTitle(log.title);
    setLogTime(log.scheduledTime || '08:00');
    setLogStatus(log.status);
    setLogModalVisible(true);
  };

  const saveLogForm = async () => {
    if (!logTitle.trim()) {
      Alert.alert('⚠️ FEHLER', 'Bitte gib einen gültigen Namen ein.');
      return;
    }

    const updatedLogs = logs.map((log) => {
      if (log.id === editingLogId) {
        return {
          ...log,
          title: logTitle.trim(),
          scheduledTime: logTime.trim(),
          status: logStatus,
        };
      }
      return log;
    });

    setLogs(updatedLogs);
    await saveData(meds, updatedLogs);
    setLogModalVisible(false);
    setEditingLogId(null);
  };

  const deleteLogItem = (id) => {
    Alert.alert(
      '🗑️ HISTORIE LÖSCHEN',
      'Möchtest du diesen Eintrag aus dem Verlauf wirklich löschen?',
      [
        { text: '❌ Abbrechen', style: 'cancel' },
        {
          text: '🗑️ Löschen',
          style: 'destructive',
          onPress: async () => {
            const updatedLogs = logs.filter((l) => l.id !== id);
            setLogs(updatedLogs);
            await saveData(meds, updatedLogs);
          },
        },
      ]
    );
  };

  // LOGIK FÜR BLUTDRUCK
  const saveBpEntry = async () => {
    const sys = parseInt(systolic, 10);
    const dia = parseInt(diastolic, 10);
    const p = pulse ? parseInt(pulse, 10) : null;

    if (isNaN(sys) || isNaN(dia) || sys <= 0 || dia <= 0) {
      Alert.alert('⚠️ FEHLER', 'Bitte gib gültige Werte für Systole und Diastole ein.');
      return;
    }

    let status = 'NORMAL';
    if (sys >= 140 || dia >= 90) {
      status = 'HYPERTONIE';
    } else if (sys >= 120 || dia >= 80) {
      status = 'HOCH-NORMAL';
    }

    const newBpLog = {
      id: Date.now().toString(),
      systolic: sys,
      diastolic: dia,
      pulse: p,
      status,
      notes: bpNotes.trim(),
      timestamp: new Date().toISOString(),
    };

    const updatedBpLogs = [newBpLog, ...bpLogs];
    setBpLogs(updatedBpLogs);
    await saveData(meds, logs, updatedBpLogs);

    setSystolic('');
    setDiastolic('');
    setPulse('');
    setBpNotes('');
    setBpModalVisible(false);
  };

  const deleteBpLog = (id) => {
    Alert.alert(
      '🗑️ LÖSCHEN',
      'Möchtest du diesen Blutdruckeintrag löschen?',
      [
        { text: '❌ Abbrechen', style: 'cancel' },
        {
          text: '🗑️ Löschen',
          style: 'destructive',
          onPress: async () => {
            const updated = bpLogs.filter((b) => b.id !== id);
            setBpLogs(updated);
            await saveData(meds, logs, updated);
          },
        },
      ]
    );
  };

  const exportBackup = async () => {
    const backupData = {
      version: 2,
      exportDate: new Date().toISOString(),
      meds: meds,
      logs: logs,
      bpLogs: bpLogs,
    };
    const jsonStr = JSON.stringify(backupData, null, 2);
    setRawJsonText(jsonStr);

    try {
      if (Platform.OS === 'android' && FileSystem && FileSystem.StorageAccessFramework) {
        const permissions = await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync();
        if (permissions.granted) {
          const fileName = `medikamentenerinnerung_sicherung_${new Date().toISOString().slice(0, 10)}.json`;
          const uri = await FileSystem.StorageAccessFramework.createFileAsync(
            permissions.directoryUri,
            fileName,
            'application/json'
          );
          await FileSystem.writeAsStringAsync(uri, jsonStr, { encoding: FileSystem.EncodingType.UTF8 });
          Alert.alert('💾 ERFOLG', 'Sicherungsdatei (.json) wurde erfolgreich gespeichert.');
          return;
        }
      }

      if (FileSystem && FileSystem.documentDirectory && Sharing) {
        const filePath = `${FileSystem.documentDirectory}medikamentenerinnerung_sicherung.json`;
        await FileSystem.writeAsStringAsync(filePath, jsonStr, { encoding: FileSystem.EncodingType.UTF8 });

        if (await Sharing.isAvailableAsync()) {
          await Sharing.shareAsync(filePath, { mimeType: 'application/json', dialogTitle: 'Sicherungsdatei speichern' });
          return;
        }
      }

      setBackupModalVisible(true);
    } catch (e) {
      console.log('Export-Fehler:', e);
      setBackupModalVisible(true);
    }
  };

  const importBackupFile = async () => {
    try {
      if (!DocumentPicker) {
        setBackupModalVisible(true);
        return;
      }

      const result = await DocumentPicker.getDocumentAsync({
        type: 'application/json',
        copyToCacheDirectory: true,
      });

      if (result.canceled || !result.assets || !result.assets[0]) return;

      const fileUri = result.assets[0].uri;
      if (FileSystem && FileSystem.readAsStringAsync) {
        const content = await FileSystem.readAsStringAsync(fileUri);
        processImportData(content);
      } else {
        setBackupModalVisible(true);
      }
    } catch (e) {
      Alert.alert('⚠️ FEHLER', 'Sicherungsdatei konnte nicht gelesen werden.');
      setBackupModalVisible(true);
    }
  };

  const processImportData = (jsonString) => {
    try {
      const parsed = JSON.parse(jsonString);
      if (!parsed || !Array.isArray(parsed.meds)) {
        throw new Error('Ungültiges Datenformat');
      }

      Alert.alert(
        '⚠️ WARNUNG: DATEN ÜBERSCHREIBEN',
        'Möchtest du alle aktuellen Einträge durch diese Sicherungsdatei ersetzen?',
        [
          { text: '❌ Abbrechen', style: 'cancel' },
          {
            text: '🔄 Überschreiben',
            style: 'destructive',
            onPress: async () => {
              const importedMeds = parsed.meds || [];
              const importedLogs = parsed.logs || [];
              const importedBpLogs = parsed.bpLogs || [];

              if (Notifications?.cancelAllScheduledNotificationsAsync) {
                await Notifications.cancelAllScheduledNotificationsAsync();
              }

              const rescheduledMeds = await Promise.all(
                importedMeds.map(async (m) => {
                  if (m.active) {
                    const nextId = await scheduleNotification(m, { silentOnPermissionError: true });
                    return { ...m, notificationId: nextId };
                  }
                  return { ...m, notificationId: null };
                })
              );

              setMeds(rescheduledMeds);
              setLogs(importedLogs);
              setBpLogs(importedBpLogs);
              await saveData(rescheduledMeds, importedLogs, importedBpLogs);
              setBackupModalVisible(false);
              setRawJsonText('');
              Alert.alert('✅ ERFOLG', 'Daten wurden erfolgreich wiederhergestellt!');
            },
          },
        ]
      );
    } catch (e) {
      Alert.alert('⚠️ FEHLER', 'Ungültige Struktur der Sicherungsdatei.');
    }
  };

  // STATISTIK-BERECHNUNG FÜR EINEN BELIEBIGEN ZEITRAUM (days = null bedeutet GESAMT)
  const getMedStatsForPeriod = (days = null) => {
    const now = new Date();
    const filteredLogs = logs.filter((item) => {
      if (days === null || !item.timestamp) return true;
      const logDate = new Date(item.timestamp);
      const diffDays = (now - logDate) / (1000 * 60 * 60 * 24);
      return diffDays <= days;
    });

    const totalLogs = filteredLogs.length;
    const takenLogs = filteredLogs.filter((l) => l.status === 'EINGENOMMEN');
    const skippedLogs = filteredLogs.filter((l) => l.status === 'ÜBERSPRUNGEN');

    const adherenceRate = totalLogs > 0 ? Math.round((takenLogs.length / totalLogs) * 100) : 0;

    let totalDelayMinutes = 0;
    let validDelayCount = 0;

    takenLogs.forEach((log) => {
      if (log.scheduledTime && log.timestamp) {
        const takenDate = new Date(log.timestamp);
        const [targetHours, targetMinutes] = log.scheduledTime.split(':').map(Number);

        const scheduledDate = new Date(takenDate);
        scheduledDate.setHours(targetHours || 0, targetMinutes || 0, 0, 0);

        const diffMs = takenDate.getTime() - scheduledDate.getTime();
        const diffMinutes = Math.round(diffMs / (1000 * 60));

        if (diffMinutes > 0) {
          totalDelayMinutes += diffMinutes;
        }
        validDelayCount++;
      }
    });

    const averageDelay = validDelayCount > 0 ? Math.round(totalDelayMinutes / validDelayCount) : 0;

    return {
      totalLogs,
      takenCount: takenLogs.length,
      skippedCount: skippedLogs.length,
      adherenceRate,
      averageDelay,
    };
  };

  // BLUTDRUCK-STATISTIK FÜR EINEN BELIEBIGEN ZEITRAUM (days = null bedeutet GESAMT)
  const getBpStatsForPeriod = (days = null) => {
    const now = new Date();
    const filteredBpLogs = bpLogs.filter((item) => {
      if (days === null || !item.timestamp) return true;
      const logDate = new Date(item.timestamp);
      const diffDays = (now - logDate) / (1000 * 60 * 60 * 24);
      return diffDays <= days;
    });

    const total = filteredBpLogs.length;
    if (total === 0) {
      return {
        total: 0,
        hypertoniaPct: 0,
        highNormalPct: 0,
        normalPct: 0,
        avgSys: 0,
        avgDia: 0,
        avgPulse: 0,
      };
    }

    const hyperCount = filteredBpLogs.filter((b) => b.status === 'HYPERTONIE').length;
    const highNormalCount = filteredBpLogs.filter((b) => b.status === 'HOCH-NORMAL').length;
    const normalCount = filteredBpLogs.filter((b) => b.status === 'NORMAL').length;

    const hypertoniaPct = Math.round((hyperCount / total) * 100);
    const highNormalPct = Math.round((highNormalCount / total) * 100);
    const normalPct = Math.round((normalCount / total) * 100);

    const sumSys = filteredBpLogs.reduce((acc, curr) => acc + curr.systolic, 0);
    const sumDia = filteredBpLogs.reduce((acc, curr) => acc + curr.diastolic, 0);

    const pulseLogs = filteredBpLogs.filter((b) => b.pulse && b.pulse > 0);
    const sumPulse = pulseLogs.reduce((acc, curr) => acc + curr.pulse, 0);

    return {
      total,
      hypertoniaPct,
      highNormalPct,
      normalPct,
      avgSys: Math.round(sumSys / total),
      avgDia: Math.round(sumDia / total),
      avgPulse: pulseLogs.length > 0 ? Math.round(sumPulse / pulseLogs.length) : 0,
    };
  };

  // Medikamenten-Zeitraeume: GESAMT, 7, 15 UND 30 TAGE
  const medPeriods = [
    { key: 'ALL', label: 'GESAMT', days: null },
    { key: '7', label: '7 TAGE', days: 7 },
    { key: '15', label: '15 TAGE', days: 15 },
    { key: '30', label: '30 TAGE', days: 30 },
  ];

  // Blutdruck-Zeitraeume: 7, 14 TAGE UND 1, 3, 6 MONATE
  const bpPeriods = [
    { key: '7', label: '7 TAGE', days: 7 },
    { key: '14', label: '14 TAGE', days: 14 },
    { key: '1M', label: '1 MONAT', days: 30 },
    { key: '3M', label: '3 MONATE', days: 90 },
    { key: '6M', label: '6 MONATE', days: 180 },
  ];

  const theme = isDarkMode ? darkColors : lightColors;

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.bg }]}>
      <StatusBar
        barStyle={isDarkMode ? 'light-content' : 'dark-content'}
        backgroundColor={theme.bg}
      />

      {/* OBERER HEADER MIT VOLLFLÄCHIGEM BANNER */}
      <View style={[styles.header, { backgroundColor: theme.headerBg, borderBottomColor: theme.cardBorder }]}>
        <Image
          source={require('./banner.png')}
          style={styles.headerBannerImage}
          resizeMode="cover"
        />
        <View style={[styles.neonBar, { backgroundColor: theme.accent, shadowColor: theme.accent }]} />
      </View>

      {/* 4-TAB NAVIGATIONSLEISTE */}
      <View style={styles.mainTabRow}>
        <TouchableOpacity
          style={[
            styles.mainTabBtn,
            {
              borderColor: theme.cardBorder,
              backgroundColor: activeTab === 'MEDS' ? theme.accent : theme.tabInactiveBg,
            },
          ]}
          onPress={() => setActiveTab('MEDS')}
          activeOpacity={0.7}
        >
          <View style={styles.tabContentRow}>
            <Text style={styles.tabEmoji}>💊</Text>
            <Text
              style={[
                styles.mainTabText,
                { color: activeTab === 'MEDS' ? '#FFFFFF' : theme.textMain },
              ]}
            >
              MEDS
            </Text>
          </View>
        </TouchableOpacity>

        <TouchableOpacity
          style={[
            styles.mainTabBtn,
            {
              borderColor: theme.cardBorder,
              backgroundColor: activeTab === 'STATS' ? theme.accent : theme.tabInactiveBg,
            },
          ]}
          onPress={() => setActiveTab('STATS')}
          activeOpacity={0.7}
        >
          <View style={styles.tabContentRow}>
            <Text style={styles.tabEmoji}>📊</Text>
            <Text
              style={[
                styles.mainTabText,
                { color: activeTab === 'STATS' ? '#FFFFFF' : theme.textMain },
              ]}
            >
              STATISTIK
            </Text>
          </View>
        </TouchableOpacity>

        <TouchableOpacity
          style={[
            styles.mainTabBtn,
            {
              borderColor: theme.cardBorder,
              backgroundColor: activeTab === 'BP' ? theme.accent : theme.tabInactiveBg,
            },
          ]}
          onPress={() => setActiveTab('BP')}
          activeOpacity={0.7}
        >
          <View style={styles.tabContentRow}>
            <Text style={styles.tabEmoji}>🫀</Text>
            <Text
              style={[
                styles.mainTabText,
                { color: activeTab === 'BP' ? '#FFFFFF' : theme.textMain },
              ]}
            >
              BLUTDRUCK
            </Text>
          </View>
        </TouchableOpacity>

        <TouchableOpacity
          style={[
            styles.mainTabBtn,
            {
              borderColor: theme.cardBorder,
              backgroundColor: activeTab === 'INFO' ? theme.accent : theme.tabInactiveBg,
            },
          ]}
          onPress={() => setActiveTab('INFO')}
          activeOpacity={0.7}
        >
          <View style={styles.tabContentRow}>
            <Text style={styles.tabEmoji}>⚙️</Text>
            <Text
              style={[
                styles.mainTabText,
                { color: activeTab === 'INFO' ? '#FFFFFF' : theme.textMain },
              ]}
            >
              INFO & DATEN
            </Text>
          </View>
        </TouchableOpacity>
      </View>

      {/* TAB 1: MEDIKAMENTE */}
      {activeTab === 'MEDS' && (
        <View style={{ flex: 1 }}>
          <View style={styles.actionRow}>
            <TouchableOpacity style={[styles.cyanBtn, { backgroundColor: theme.accent }]} onPress={openNewModal}>
              <Text style={[styles.btnText, { color: theme.btnTextColor }]}>➕ NEUES MEDIKAMENT ERSTELLEN</Text>
            </TouchableOpacity>
          </View>

          <FlatList
            data={meds}
            keyExtractor={(item) => item.id}
            contentContainerStyle={styles.listContainer}
            ListEmptyComponent={
              <View style={[styles.emptyCard, { backgroundColor: theme.cardBg, borderColor: theme.cardBorder }]}>
                <Text style={[styles.emptyText, { color: theme.textSub }]}>[ 📭 KEINE MEDIKAMENTE ERFASST ]</Text>
                <Text style={[styles.emptySubText, { color: theme.textMuted }]}>Tippe oben auf den Button, um einen Eintrag zu erstellen.</Text>
              </View>
            }
            renderItem={({ item }) => (
              <View style={[styles.card, { backgroundColor: theme.cardBg, borderColor: theme.cardBorder }, !item.active && styles.cardInactive]}>
                <View style={styles.cardHeader}>
                  <View style={{ flex: 1 }}>
                    <View style={styles.timeBadge}>
                      <Text style={[styles.cardTime, { color: theme.secondaryAccent }]}>⏰ {item.time} UHR</Text>
                    </View>
                    <Text style={[styles.cardTitle, { color: theme.textMain }]}>💊 {item.title.toUpperCase()}</Text>
                  </View>
                  <Switch
                    trackColor={{ false: '#CBD5E1', true: '#00F0FF' }}
                    thumbColor={item.active ? (isDarkMode ? '#00F0FF' : '#0284C7') : '#64748B'}
                    onValueChange={() => toggleMedication(item.id)}
                    value={item.active}
                  />
                </View>

                <View style={styles.cardBody}>
                  <Text style={[styles.cardSub, { color: theme.textSub }]}>
                    🧪 DOSIERUNG: <Text style={{ color: theme.textMain, fontWeight: '800' }}>{item.dosage}</Text>
                  </Text>
                  {item.notes ? <Text style={[styles.cardNotes, { color: theme.textMuted }]}>📝 HINWEIS: {item.notes}</Text> : null}
                </View>

                <View style={styles.cardFooterContainer}>
                  <View style={styles.cardFooterRow}>
                    <TouchableOpacity style={[styles.smallBtn, styles.greenBtn]} onPress={() => markAsTaken(item)}>
                      <Text style={styles.smallBtnTextGreen}>✅ NEHMEN</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={[styles.smallBtn, styles.amberBtn]} onPress={() => { setSelectedMedForSnooze(item); setSnoozeModalVisible(true); }}>
                      <Text style={styles.smallBtnTextAmber}>⏱️ SPÄTER</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={[styles.smallBtn, styles.purpleBtn]} onPress={() => skipMedication(item)}>
                      <Text style={styles.smallBtnTextPurple}>⏭️ ÜBERSPRINGEN</Text>
                    </TouchableOpacity>
                  </View>
                  <View style={styles.cardFooterRow}>
                    <TouchableOpacity style={[styles.smallBtn, styles.blueBtn]} onPress={() => openEditModal(item)}>
                      <Text style={styles.smallBtnTextBlue}>✏️ BEARBEITEN</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={[styles.smallBtn, styles.redBtn]} onPress={() => deleteMedication(item.id)}>
                      <Text style={styles.smallBtnTextRed}>🗑️ LÖSCHEN</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              </View>
            )}
          />
        </View>
      )}

      {/* TAB 2: STATISTIK MEDIKAMENTE */}
      {activeTab === 'STATS' && (
        <ScrollView contentContainerStyle={styles.statsContainer}>
          <Text style={[styles.sectionHeaderTitle, { color: theme.accent }]}>
            📊 AUSWERTUNG
          </Text>

          <View style={styles.allPeriodsGrid}>
            {medPeriods.map((period) => {
              const pStats = getMedStatsForPeriod(period.days);
              return (
                <View
                  key={period.key}
                  style={[
                    styles.periodSummaryCardCompact,
                    { backgroundColor: theme.cardBg, borderColor: theme.cardBorder },
                  ]}
                >
                  <View style={styles.compactTopRow}>
                    <Text style={[styles.periodBadgeTitleCompact, { color: theme.accent }]}>
                      {period.label}
                    </Text>
                    <Text style={[styles.periodEntryCountCompact, { color: theme.textMuted }]}>
                      {pStats.takenCount}/{pStats.totalLogs} eingen. · {pStats.skippedCount} überspr.
                    </Text>
                  </View>

                  <View style={styles.compactMetricsRow}>
                    <View style={styles.compactMetricCell}>
                      <Text style={[styles.compactMetricValue, { color: '#10B981' }]}>
                        {pStats.adherenceRate}%
                      </Text>
                      <Text style={[styles.compactMetricLabel, { color: theme.textSub }]}>
                        QUOTE
                      </Text>
                    </View>

                    <View style={[styles.compactVerticalDivider, { backgroundColor: theme.cardBorder }]} />

                    <View style={styles.compactMetricCell}>
                      <Text style={[styles.compactMetricValue, { color: '#F59E0B' }]}>
                        {pStats.averageDelay}m
                      </Text>
                      <Text style={[styles.compactMetricLabel, { color: theme.textSub }]}>
                        Ø VERSPÄTUNG
                      </Text>
                    </View>
                  </View>
                </View>
              );
            })}
          </View>

          <Text style={[styles.sectionHeaderTitle, { color: theme.textMain, marginTop: 14 }]}>
            📋 HISTORIE ({logs.length} EINTRÄGE)
          </Text>

          {logs.length === 0 ? (
            <View style={[styles.emptyCard, { backgroundColor: theme.cardBg, borderColor: theme.cardBorder }]}>
              <Text style={[styles.emptyText, { color: theme.textSub }]}>[ 📭 NOCH KEINE STATISTIK-DATEN ]</Text>
            </View>
          ) : (
            logs.map((log) => (
              <View key={log.id} style={[styles.logItem, { backgroundColor: theme.cardBg, borderColor: theme.cardBorder }]}>
                <View style={{ flex: 1, marginRight: 8 }}>
                  <Text style={[styles.logTitle, { color: theme.textMain }]}>💊 {log.title}</Text>
                  <Text style={[styles.logDate, { color: theme.textMuted }]}>
                    {new Date(log.timestamp).toLocaleString('de-DE')} | Soll: {log.scheduledTime || '08:00'} Uhr
                  </Text>
                </View>

                <View style={{ alignItems: 'flex-end', gap: 6 }}>
                  <View style={[styles.statusBadge, log.status === 'EINGENOMMEN' ? styles.badgeTaken : styles.badgeSkipped]}>
                    <Text style={log.status === 'EINGENOMMEN' ? styles.badgeTextTaken : styles.badgeTextSkipped}>{log.status}</Text>
                  </View>
                  <View style={{ flexDirection: 'row', gap: 6 }}>
                    <TouchableOpacity style={styles.logActionBtn} onPress={() => openEditLogModal(log)}>
                      <Text style={{ fontSize: 12 }}>✏️</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={styles.logActionBtn} onPress={() => deleteLogItem(log.id)}>
                      <Text style={{ fontSize: 12 }}>🗑️</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              </View>
            ))
          )}
        </ScrollView>
      )}

      {/* TAB 3: BLUTDRUCK-TAGEBUCH + STATISTIK (7, 14 TAGE UND 1, 3, 6 MONATE) */}
      {activeTab === 'BP' && (
        <ScrollView contentContainerStyle={styles.statsContainer}>
          <Text style={[styles.sectionHeaderTitle, { color: theme.accent }]}>
            🫀 BLUTDRUCK-AUSWERTUNG
          </Text>

          <View style={styles.allPeriodsGrid}>
            {bpPeriods.map((period) => {
              const pBpStats = getBpStatsForPeriod(period.days);
              return (
                <View
                  key={period.key}
                  style={[styles.bpStatsCardCompact, { backgroundColor: theme.cardBg, borderColor: theme.cardBorder }]}
                >
                  <View style={styles.compactTopRow}>
                    <Text style={[styles.periodBadgeTitleCompact, { color: theme.accent }]}>
                      {period.label}
                    </Text>
                    <Text style={[styles.periodEntryCountCompact, { color: theme.textMuted }]}>
                      {pBpStats.total} Messungen
                      {pBpStats.total > 0 ? ` · Ø ${pBpStats.avgSys}/${pBpStats.avgDia}` : ''}
                      {pBpStats.avgPulse > 0 ? ` · Puls ${pBpStats.avgPulse}` : ''}
                    </Text>
                  </View>

                  <View style={styles.bpBarContainerCompact}>
                    <View style={[styles.bpBarSegment, { backgroundColor: '#EF4444', flex: pBpStats.hypertoniaPct || 1 }]} />
                    <View style={[styles.bpBarSegment, { backgroundColor: '#F59E0B', flex: pBpStats.highNormalPct || 1 }]} />
                    <View style={[styles.bpBarSegment, { backgroundColor: '#10B981', flex: pBpStats.normalPct || 1 }]} />
                  </View>

                  <View style={styles.bpPctGridCompact}>
                    <Text style={{ fontSize: 11, fontWeight: '800', color: '#EF4444' }}>
                      🔴 {pBpStats.hypertoniaPct}%
                    </Text>
                    <Text style={{ fontSize: 11, fontWeight: '800', color: '#F59E0B' }}>
                      🟡 {pBpStats.highNormalPct}%
                    </Text>
                    <Text style={{ fontSize: 11, fontWeight: '800', color: '#10B981' }}>
                      🟢 {pBpStats.normalPct}%
                    </Text>
                  </View>
                </View>
              );
            })}
          </View>

          <TouchableOpacity
            style={[styles.cyanBtn, { backgroundColor: theme.accent, marginTop: 12, marginBottom: 14 }]}
            onPress={() => setBpModalVisible(true)}
          >
            <Text style={[styles.btnText, { color: theme.btnTextColor, fontSize: 12 }]}>➕ MESSUNG EINTRAGEN</Text>
          </TouchableOpacity>

          <Text style={[styles.sectionHeaderTitle, { color: theme.textMain }]}>
            📋 HISTORIE DER MESSUNGEN
          </Text>

          {bpLogs.length === 0 ? (
            <View style={[styles.emptyCard, { backgroundColor: theme.cardBg, borderColor: theme.cardBorder }]}>
              <Text style={[styles.emptyText, { color: theme.textSub }]}>[ 📭 KEINE BLUTDRUCKMESSUNGEN ]</Text>
              <Text style={[styles.emptySubText, { color: theme.textMuted }]}>Tippe oben auf "➕ MESSUNG EINTRAGEN".</Text>
            </View>
          ) : (
            bpLogs.map((item) => {
              let badgeStyle = styles.badgeGreen;
              let badgeText = styles.badgeTextGreen;
              if (item.status === 'HYPERTONIE') {
                badgeStyle = styles.badgeRed;
                badgeText = styles.badgeTextRed;
              } else if (item.status === 'HOCH-NORMAL') {
                badgeStyle = styles.badgeAmber;
                badgeText = styles.badgeTextAmber;
              }

              return (
                <View key={item.id} style={[styles.card, { backgroundColor: theme.cardBg, borderColor: theme.cardBorder }]}>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                    <View>
                      <Text style={{ fontSize: 20, fontWeight: '900', color: theme.textMain }}>
                        {item.systolic} / {item.diastolic} <Text style={{ fontSize: 12, color: theme.textMuted }}>mmHg</Text>
                      </Text>
                      {item.pulse ? (
                        <Text style={{ fontSize: 12, color: theme.textSub, marginTop: 2 }}>
                          ❤️ Puls: <Text style={{ fontWeight: '800' }}>{item.pulse} BPM</Text>
                        </Text>
                      ) : null}
                    </View>

                    <View style={{ alignItems: 'flex-end', gap: 6 }}>
                      <View style={[styles.statusBadge, badgeStyle]}>
                        <Text style={badgeText}>{item.status}</Text>
                      </View>
                      <TouchableOpacity onPress={() => deleteBpLog(item.id)}>
                        <Text style={{ fontSize: 12, color: '#EF4444', fontWeight: '800' }}>🗑️ Löschen</Text>
                      </TouchableOpacity>
                    </View>
                  </View>

                  <Text style={{ fontSize: 10, color: theme.textMuted, marginTop: 8 }}>
                    📅 {new Date(item.timestamp).toLocaleString('de-DE')}
                  </Text>
                  {item.notes ? (
                    <Text style={{ fontSize: 11, fontStyle: 'italic', color: theme.textSub, marginTop: 4 }}>
                      📝 {item.notes}
                    </Text>
                  ) : null}
                </View>
              );
            })
          )}
        </ScrollView>
      )}

      {/* TAB 4: INFO & DATEN */}
      {activeTab === 'INFO' && (
        <ScrollView contentContainerStyle={styles.statsContainer}>
          <Text style={[styles.sectionHeaderTitle, { color: theme.accent }]}>
            🎨 ERSCHEINUNGSBILD & MODUS
          </Text>

          <View style={[styles.bpStatsCard, { backgroundColor: theme.cardBg, borderColor: theme.cardBorder }]}>
            <View style={styles.themeSettingRow}>
              <View style={{ flex: 1, marginRight: 12 }}>
                <Text style={[styles.bpStatsTitle, { color: theme.textMain, marginBottom: 4 }]}>
                  {isDarkMode ? '🌙 DUNKELMODUS AKTIV' : '☀️ HELLMODUS AKTIV'}
                </Text>
                <Text style={[styles.guideText, { color: theme.textSub }]}>
                  Wechsle zwischen hellem und dunklem Design für die gesamte App.
                </Text>
              </View>
              <Switch
                trackColor={{ false: '#BAE6FD', true: '#00F0FF' }}
                thumbColor={isDarkMode ? '#00F0FF' : '#0284C7'}
                onValueChange={toggleTheme}
                value={isDarkMode}
              />
            </View>
          </View>

          <Text style={[styles.sectionHeaderTitle, { color: theme.accent, marginTop: 6 }]}>
            ⚙️ DATENSICHERUNG & WIEDERHERSTELLUNG
          </Text>

          <View style={[styles.bpStatsCard, { backgroundColor: theme.cardBg, borderColor: theme.cardBorder }]}>
            <Text style={[styles.bpStatsTitle, { color: theme.textMain }]}>💾 DATENVERWALTUNG</Text>
            <Text style={[styles.guideText, { color: theme.textSub, marginBottom: 16 }]}>
              Sichere all deine Medikamente, Einnahme-Berichte und Blutdruckwerte als JSON-Datei oder spiele ein bestehendes Backup wieder ein.
            </Text>

            <View style={{ gap: 10 }}>
              <TouchableOpacity style={[styles.cyanBtn, { backgroundColor: theme.accent }]} onPress={exportBackup}>
                <Text style={[styles.btnText, { color: theme.btnTextColor }]}>💾 DATEN SICHERN (.JSON)</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[styles.outlineBtn, { borderColor: theme.outlineBorder, backgroundColor: theme.outlineBg }]} onPress={importBackupFile}>
                <Text style={[styles.outlineBtnText, { color: theme.outlineText }]}>📂 DATEN LADEN / WIEDERHERSTELLEN</Text>
              </TouchableOpacity>
            </View>
          </View>

          {/* AUFKLAPPBARE BEDIENUNGSANLEITUNG */}
          <TouchableOpacity
            style={[
              styles.accordionHeaderCard,
              { backgroundColor: theme.cardBg, borderColor: theme.cardBorder },
            ]}
            onPress={() => setIsGuideExpanded((prev) => !prev)}
            activeOpacity={0.75}
          >
            <Text style={[styles.accordionHeaderTitle, { color: theme.accent }]}>
              📖 BEDIENUNGSANLEITUNG & HILFE
            </Text>
          </TouchableOpacity>

          {isGuideExpanded && (
            <View style={[styles.bpStatsCard, { backgroundColor: theme.cardBg, borderColor: theme.cardBorder, marginTop: 8 }]}>
              <View style={[styles.guideRow, { borderColor: theme.cardBorder }]}>
                <Text style={[styles.guideHeader, { color: theme.accent }]}>1. SCHRITT FÜR SCHRITT: SO FUNKTIONIERT DIE APP</Text>
                <Text style={[styles.guideText, { color: theme.textMain }]}>
                  • <Text style={{ fontWeight: '800' }}>💊 MEDS:</Text> Lege Medikamente mit Dosis, Uhrzeit und Hinweis an. Über den Schalter rechts aktivierst oder pausierst du tägliche Erinnerungen. Mit <Text style={{ fontWeight: '800' }}>✅ Nehmen</Text>, <Text style={{ fontWeight: '800' }}>⏱️ Später</Text> oder <Text style={{ fontWeight: '800' }}>⏭️ Überspringen</Text> protokollierst du eine Einnahme direkt.{'\n'}
                  • <Text style={{ fontWeight: '800' }}>📊 STATISTIK:</Text> Zeigt dir <Text style={{ fontWeight: '800' }}>Gesamt, 7, 15 und 30 Tage</Text> kompakt auf einen Blick.{'\n'}
                  • <Text style={{ fontWeight: '800' }}>🫀 BLUTDRUCK:</Text> Erfasst Systole, Diastole, Puls und Notizen und wertet <Text style={{ fontWeight: '800' }}>7, 14 Tage sowie 1, 3 und 6 Monate</Text> direkt aus.{'\n'}
                  • <Text style={{ fontWeight: '800' }}>⚙️ INFO & DATEN:</Text> Enthält den Hell-/Dunkelmodus, die aufklappbare Anleitung sowie JSON-Backups zum Sichern und Wiederherstellen deiner Daten.
                </Text>
              </View>

              <View style={[styles.guideRow, { borderColor: theme.cardBorder }]}>
                <Text style={[styles.guideHeader, { color: theme.accent }]}>2. LOGIK DER ZEITRÄUME & AUSWERTUNGEN</Text>
                <Text style={[styles.guideText, { color: theme.textMain }]}>
                  • <Text style={{ fontWeight: '800' }}>Zeitfenster:</Text> Berücksichtigt alle Einträge ab dem heutigen Zeitpunkt bis in den gewählten Zeitraum zurück.{'\n'}
                  • <Text style={{ fontWeight: '800' }}>Einnahmequote (%):</Text> Berechnet, wie viel Prozent der protokollierten Einträge im jeweiligen Zeitraum als <Text style={{ fontWeight: '800' }}>EINGENOMMEN</Text> markiert wurden.{'\n'}
                  • <Text style={{ fontWeight: '800' }}>Ø Verspätung (Min.):</Text> Vergleicht den tatsächlichen Protokoll-Zeitpunkt mit deiner hinterlegten Soll-Uhrzeit (nur positive Verzögerungen werden aufsummiert und gemittelt).{'\n'}
                  • <Text style={{ fontWeight: '800' }}>Blutdruck-Kategorien:</Text> <Text style={{ fontWeight: '800' }}>Hypertonie</Text> (ab 140 systolisch oder ab 90 diastolisch), <Text style={{ fontWeight: '800' }}>Hoch-Normal</Text> (120–139 systolisch oder 80–89 diastolisch) und <Text style={{ fontWeight: '800' }}>Optimal</Text> (darunter). Zusätzlich werden Ø Blutdruck und Ø Puls angezeigt.
                </Text>
              </View>

              <View style={[styles.guideRow, { borderColor: theme.cardBorder }]}>
                <Text style={[styles.guideHeader, { color: theme.accent }]}>3. PUSH-BENACHRICHTIGUNGEN & HISTORIE</Text>
                <Text style={[styles.guideText, { color: theme.textMain }]}>
                  Wenn Benachrichtigungen aktiv sind, kannst du Alarme direkt bestätigen, verzögern oder überspringen. Alle protokollierten Einnahmen und Blutdruckwerte lassen sich in der Historie nachträglich bearbeiten oder löschen.
                </Text>
              </View>

              <View style={[styles.guideRow, { borderColor: theme.cardBorder, borderBottomWidth: 0 }]}>
                <Text style={[styles.guideHeader, { color: theme.accent }]}>4. DUNKELMODUS & DATENSICHERUNG</Text>
                <Text style={[styles.guideText, { color: theme.textMain }]}>
                  Unter <Text style={{ fontWeight: '800' }}>INFO & DATEN</Text> wechselst du jederzeit zwischen <Text style={{ fontWeight: '800' }}>Hell</Text> und <Text style={{ fontWeight: '800' }}>Dunkel</Text>. Da alle Daten lokal auf deinem Gerät gespeichert werden, empfiehlt sich ein regelmäßiges <Text style={{ fontWeight: '800' }}>JSON-Backup</Text> im selben Bereich.
                </Text>
              </View>
            </View>
          )}
        </ScrollView>
      )}

      {/* FOOTER */}
      <View style={[styles.developerFooter, { borderColor: theme.cardBorder, backgroundColor: theme.cardBg }]}>
        <Text style={[styles.developerText, { color: theme.textMuted }]}>
          👨‍💻 Entwickler: Özgür Cetin | ✉️ ozgur.cetin@web.de
        </Text>
      </View>

      {/* MODAL: BLUTDRUCK MESSUNG ANLEGEN */}
      <Modal visible={bpModalVisible} animationType="slide" transparent={true}>
        <View style={[styles.modalOverlay, { backgroundColor: theme.modalOverlay }]}>
          <View style={[styles.modalContent, { backgroundColor: theme.cardBg, borderColor: theme.accent }]}>
            <Text style={[styles.modalTitle, { color: theme.accent }]}>🫀 BLUTDRUCK MESSUNG</Text>
            <View style={[styles.neonBar, { backgroundColor: theme.accent, shadowColor: theme.accent }]} />

            <Text style={[styles.inputLabel, { color: theme.textSub }]}>SYSTOLISCH (mmHg)</Text>
            <TextInput
              style={[styles.input, { backgroundColor: theme.inputBg, borderColor: theme.cardBorder, color: theme.textMain }]}
              placeholder="z.B. 120"
              placeholderTextColor={theme.placeholder}
              keyboardType="numeric"
              returnKeyType="next"
              blurOnSubmit={false}
              onSubmitEditing={() => bpDiastolicRef.current?.focus()}
              value={systolic}
              onChangeText={setSystolic}
            />

            <Text style={[styles.inputLabel, { color: theme.textSub }]}>DIASTOLISCH (mmHg)</Text>
            <TextInput
              ref={bpDiastolicRef}
              style={[styles.input, { backgroundColor: theme.inputBg, borderColor: theme.cardBorder, color: theme.textMain }]}
              placeholder="z.B. 80"
              placeholderTextColor={theme.placeholder}
              keyboardType="numeric"
              returnKeyType="next"
              blurOnSubmit={false}
              onSubmitEditing={() => bpPulseRef.current?.focus()}
              value={diastolic}
              onChangeText={setDiastolic}
            />

            <Text style={[styles.inputLabel, { color: theme.textSub }]}>PULS (BPM - Optional)</Text>
            <TextInput
              ref={bpPulseRef}
              style={[styles.input, { backgroundColor: theme.inputBg, borderColor: theme.cardBorder, color: theme.textMain }]}
              placeholder="z.B. 72"
              placeholderTextColor={theme.placeholder}
              keyboardType="numeric"
              returnKeyType="next"
              blurOnSubmit={false}
              onSubmitEditing={() => bpNotesRef.current?.focus()}
              value={pulse}
              onChangeText={setPulse}
            />

            <Text style={[styles.inputLabel, { color: theme.textSub }]}>HINWEIS / NOTIZ (Optional)</Text>
            <TextInput
              ref={bpNotesRef}
              style={[styles.input, { backgroundColor: theme.inputBg, borderColor: theme.cardBorder, color: theme.textMain }]}
              placeholder="z.B. Ruhig im Sitzen gemessen"
              placeholderTextColor={theme.placeholder}
              returnKeyType="done"
              onSubmitEditing={saveBpEntry}
              value={bpNotes}
              onChangeText={setBpNotes}
            />

            <View style={styles.modalBtnRow}>
              <TouchableOpacity
                style={[styles.modalActionBtn, { backgroundColor: theme.accent }]}
                onPress={saveBpEntry}
                activeOpacity={0.8}
              >
                <Text style={[styles.modalActionBtnText, { color: theme.btnTextColor }]}>💾 SPEICHERN</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.modalActionBtn, styles.modalCancelBtn, { borderColor: theme.outlineBorder, backgroundColor: theme.outlineBg }]}
                onPress={() => setBpModalVisible(false)}
                activeOpacity={0.8}
              >
                <Text style={[styles.modalActionBtnText, { color: theme.outlineText }]}>❌ ABBRECHEN</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* MODAL: HISTORIE BEARBEITEN */}
      <Modal visible={logModalVisible} animationType="fade" transparent={true}>
        <View style={[styles.modalOverlay, { backgroundColor: theme.modalOverlay }]}>
          <View style={[styles.modalContent, { backgroundColor: theme.cardBg, borderColor: theme.accent }]}>
            <Text style={[styles.modalTitle, { color: theme.accent }]}>✏️ HISTORIE BEARBEITEN</Text>
            <View style={[styles.neonBar, { backgroundColor: theme.accent, shadowColor: theme.accent }]} />

            <Text style={[styles.inputLabel, { color: theme.textSub }]}>💊 MEDIKAMENTEN-NAME</Text>
            <TextInput
              style={[styles.input, { backgroundColor: theme.inputBg, borderColor: theme.cardBorder, color: theme.textMain }]}
              returnKeyType="next"
              blurOnSubmit={false}
              onSubmitEditing={() => logTimeRef.current?.focus()}
              value={logTitle}
              onChangeText={setLogTitle}
            />

            <Text style={[styles.inputLabel, { color: theme.textSub }]}>⏰ SOLL-UHRZEIT (HH:MM)</Text>
            <TextInput
              ref={logTimeRef}
              style={[styles.input, { backgroundColor: theme.inputBg, borderColor: theme.cardBorder, color: theme.textMain }]}
              returnKeyType="done"
              onSubmitEditing={saveLogForm}
              value={logTime}
              onChangeText={setLogTime}
              keyboardType="numeric"
              maxLength={5}
            />

            <Text style={[styles.inputLabel, { color: theme.textSub }]}>📌 STATUS</Text>
            <View style={{ flexDirection: 'row', gap: 10, marginTop: 4 }}>
              <TouchableOpacity
                style={[styles.statusSelectBtn, logStatus === 'EINGENOMMEN' && { backgroundColor: 'rgba(16, 185, 129, 0.3)', borderColor: '#10B981' }, { borderColor: theme.cardBorder }]}
                onPress={() => setLogStatus('EINGENOMMEN')}
              >
                <Text style={{ color: logStatus === 'EINGENOMMEN' ? '#10B981' : theme.textMuted, fontWeight: '800' }}>✅ EINGENOMMEN</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.statusSelectBtn, logStatus === 'ÜBERSPRUNGEN' && { backgroundColor: 'rgba(168, 85, 247, 0.3)', borderColor: '#A855F7' }, { borderColor: theme.cardBorder }]}
                onPress={() => setLogStatus('ÜBERSPRUNGEN')}
              >
                <Text style={{ color: logStatus === 'ÜBERSPRUNGEN' ? '#A855F7' : theme.textMuted, fontWeight: '800' }}>⏭️ ÜBERSPRUNGEN</Text>
              </TouchableOpacity>
            </View>

            <View style={styles.modalBtnRow}>
              <TouchableOpacity
                style={[styles.modalActionBtn, { backgroundColor: theme.accent }]}
                onPress={saveLogForm}
                activeOpacity={0.8}
              >
                <Text style={[styles.modalActionBtnText, { color: theme.btnTextColor }]}>💾 SPEICHERN</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.modalActionBtn, styles.modalCancelBtn, { borderColor: theme.outlineBorder, backgroundColor: theme.outlineBg }]}
                onPress={() => setLogModalVisible(false)}
                activeOpacity={0.8}
              >
                <Text style={[styles.modalActionBtnText, { color: theme.outlineText }]}>❌ ABBRECHEN</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* MODAL: SPÄTER / SNOOZE */}
      <Modal visible={snoozeModalVisible} animationType="fade" transparent={true}>
        <View style={[styles.modalOverlay, { backgroundColor: theme.modalOverlay }]}>
          <View style={[styles.modalContent, { backgroundColor: theme.cardBg, borderColor: theme.accent }]}>
            <Text style={[styles.modalTitle, { color: theme.accent }]}>⏳ ERINNERUNG VERZÖGERN</Text>
            <Text style={[styles.modalSub, { color: theme.textSub }]}>Wähle eine Zeitspanne:</Text>

            <View style={styles.snoozeGrid}>
              <TouchableOpacity style={styles.snoozeOptionBtn} onPress={() => { executeSnooze(selectedMedForSnooze, 15); setSnoozeModalVisible(false); }}>
                <Text style={styles.snoozeOptionText}>⏱️ +15 MIN</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.snoozeOptionBtn} onPress={() => { executeSnooze(selectedMedForSnooze, 30); setSnoozeModalVisible(false); }}>
                <Text style={styles.snoozeOptionText}>⏱️ +30 MIN</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.snoozeOptionBtn} onPress={() => { executeSnooze(selectedMedForSnooze, 45); setSnoozeModalVisible(false); }}>
                <Text style={styles.snoozeOptionText}>⏱️ +45 MIN</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.snoozeOptionBtn} onPress={() => { executeSnooze(selectedMedForSnooze, 60); setSnoozeModalVisible(false); }}>
                <Text style={styles.snoozeOptionText}>⏱️ +60 MIN</Text>
              </TouchableOpacity>
            </View>

            <Text style={[styles.inputLabel, { color: theme.textSub, marginTop: 16 }]}>⚙️ FREI WÄHLBAR (MINUTEN)</Text>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <TextInput
                style={[styles.input, { flex: 1, backgroundColor: theme.inputBg, borderColor: theme.cardBorder, color: theme.textMain }]}
                placeholder="z.B. 90"
                placeholderTextColor={theme.placeholder}
                keyboardType="numeric"
                returnKeyType="done"
                onSubmitEditing={handleCustomSnoozeSubmit}
                value={customSnoozeMinutes}
                onChangeText={setCustomSnoozeMinutes}
              />
              <TouchableOpacity style={[styles.cyanBtn, { flex: 0.8, backgroundColor: theme.accent }]} onPress={handleCustomSnoozeSubmit}>
                <Text style={[styles.btnText, { color: theme.btnTextColor }]}>OK</Text>
              </TouchableOpacity>
            </View>

            <TouchableOpacity style={[styles.closeModalBtn, { borderColor: theme.outlineBorder, backgroundColor: theme.outlineBg }]} onPress={() => setSnoozeModalVisible(false)}>
              <Text style={[styles.closeModalBtnText, { color: theme.outlineText }]}>❌ ABBRECHEN</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* MODAL: MEDIKAMENT ANLEGEN / BEARBEITEN */}
      <Modal visible={modalVisible} animationType="slide" transparent={true}>
        <View style={[styles.modalOverlay, { backgroundColor: theme.modalOverlay }]}>
          <View style={[styles.modalContent, { backgroundColor: theme.cardBg, borderColor: theme.accent }]}>
            <Text style={[styles.modalTitle, { color: theme.accent }]}>
              {editingMedId ? '✏️ MEDIKAMENT BEARBEITEN' : '➕ NEUES MEDIKAMENT'}
            </Text>
            <View style={[styles.neonBar, { backgroundColor: theme.accent, shadowColor: theme.accent }]} />

            <Text style={[styles.inputLabel, { color: theme.textSub }]}>💊 NAME DES MEDIKAMENTS</Text>
            <TextInput
              style={[styles.input, { backgroundColor: theme.inputBg, borderColor: theme.cardBorder, color: theme.textMain }]}
              placeholder="z.B. Ibuprofen"
              placeholderTextColor={theme.placeholder}
              returnKeyType="next"
              blurOnSubmit={false}
              onSubmitEditing={() => medDosageRef.current?.focus()}
              value={title}
              onChangeText={setTitle}
            />

            <Text style={[styles.inputLabel, { color: theme.textSub }]}>🧪 DOSIERUNG</Text>
            <TextInput
              ref={medDosageRef}
              style={[styles.input, { backgroundColor: theme.inputBg, borderColor: theme.cardBorder, color: theme.textMain }]}
              placeholder="z.B. 400mg / 1 Tablette"
              placeholderTextColor={theme.placeholder}
              returnKeyType="next"
              blurOnSubmit={false}
              onSubmitEditing={() => medTimeRef.current?.focus()}
              value={dosage}
              onChangeText={setDosage}
            />

            <Text style={[styles.inputLabel, { color: theme.textSub }]}>⏰ UHRZEIT (HH:MM)</Text>
            <TextInput
              ref={medTimeRef}
              style={[styles.input, { backgroundColor: theme.inputBg, borderColor: theme.cardBorder, color: theme.textMain }]}
              placeholder="08:00"
              placeholderTextColor={theme.placeholder}
              returnKeyType="next"
              blurOnSubmit={false}
              onSubmitEditing={() => medNotesRef.current?.focus()}
              value={time}
              onChangeText={handleTimeChange}
              keyboardType="numeric"
              maxLength={5}
            />

            <Text style={[styles.inputLabel, { color: theme.textSub }]}>📝 HINWEIS / NOTIZ</Text>
            <TextInput
              ref={medNotesRef}
              style={[styles.input, { backgroundColor: theme.inputBg, borderColor: theme.cardBorder, color: theme.textMain }]}
              placeholder="z.B. Nach dem Essen einnehmen"
              placeholderTextColor={theme.placeholder}
              returnKeyType="done"
              onSubmitEditing={saveMedicationForm}
              value={notes}
              onChangeText={setNotes}
            />

            <View style={styles.modalBtnRow}>
              <TouchableOpacity
                style={[styles.modalActionBtn, { backgroundColor: theme.accent }]}
                onPress={saveMedicationForm}
                activeOpacity={0.8}
              >
                <Text style={[styles.modalActionBtnText, { color: theme.btnTextColor }]}>💾 SPEICHERN</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.modalActionBtn, styles.modalCancelBtn, { borderColor: theme.outlineBorder, backgroundColor: theme.outlineBg }]}
                onPress={() => setModalVisible(false)}
                activeOpacity={0.8}
              >
                <Text style={[styles.modalActionBtnText, { color: theme.outlineText }]}>❌ ABBRECHEN</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* MODAL: MANUELLE SICHERUNG */}
      <Modal visible={backupModalVisible} animationType="fade" transparent={true}>
        <View style={[styles.modalOverlay, { backgroundColor: theme.modalOverlay }]}>
          <View style={[styles.modalContent, { backgroundColor: theme.cardBg, borderColor: theme.accent }]}>
            <Text style={[styles.modalTitle, { color: theme.accent }]}>💾 DATENSICHERUNG</Text>
            <TextInput style={[styles.input, styles.textArea, { backgroundColor: theme.inputBg, borderColor: theme.cardBorder, color: theme.textMain }]} multiline numberOfLines={8} value={rawJsonText} onChangeText={setRawJsonText} placeholder="Sicherungscode..." placeholderTextColor={theme.placeholder} />
            <View style={styles.modalBtnRow}>
              <TouchableOpacity
                style={[styles.modalActionBtn, { backgroundColor: theme.accent }]}
                onPress={() => processImportData(rawJsonText)}
                activeOpacity={0.8}
              >
                <Text style={[styles.modalActionBtnText, { color: theme.btnTextColor }]}>📂 LADEN</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.modalActionBtn, styles.modalCancelBtn, { borderColor: theme.outlineBorder, backgroundColor: theme.outlineBg }]}
                onPress={() => setBackupModalVisible(false)}
                activeOpacity={0.8}
              >
                <Text style={[styles.modalActionBtnText, { color: theme.outlineText }]}>❌ SCHLIESSEN</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

// FARBPALETTEN (Heller Look inspiriert von den erstellten Motiven + Dunkelmodus)
const lightColors = {
  bg: '#F8FAFC',
  headerBg: '#EFF6FF',
  cardBg: '#FFFFFF',
  cardBorder: '#CBD5E1',
  textMain: '#0B1F3A',
  textSub: '#334155',
  textMuted: '#64748B',
  accent: '#0284C7',
  secondaryAccent: '#0F766E',
  btnTextColor: '#FFFFFF',
  tabInactiveBg: '#E0F2FE',
  outlineBorder: '#0284C7',
  outlineBg: 'rgba(2, 132, 199, 0.08)',
  outlineText: '#0284C7',
  inputBg: '#F1F5F9',
  placeholder: '#94A3B8',
  modalOverlay: 'rgba(11, 31, 58, 0.45)',
};

const darkColors = {
  bg: '#030712',
  headerBg: '#061021',
  cardBg: '#0B1528',
  cardBorder: '#1E293B',
  textMain: '#F8FAFC',
  textSub: '#94A3B8',
  textMuted: '#64748B',
  accent: '#00F0FF',
  secondaryAccent: '#10B981',
  btnTextColor: '#030712',
  tabInactiveBg: '#0F172A',
  outlineBorder: '#38BDF8',
  outlineBg: 'rgba(56, 189, 248, 0.05)',
  outlineText: '#38BDF8',
  inputBg: '#030712',
  placeholder: '#64748B',
  modalOverlay: 'rgba(3, 7, 18, 0.85)',
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  header: {
    width: '100%',
    borderBottomWidth: 1,
    overflow: 'hidden',
  },
  headerBannerImage: {
    width: '100%',
    height: 112,
  },
  neonBar: {
    height: 2,
    width: '100%',
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.6,
    shadowRadius: 6,
    elevation: 3,
  },
  mainTabRow: {
    flexDirection: 'row',
    paddingHorizontal: 10,
    marginTop: 10,
    marginBottom: 6,
    gap: 4,
  },
  mainTabBtn: {
    flex: 1,
    paddingVertical: 10,
    paddingHorizontal: 2,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
  },
  tabContentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
  },
  tabEmoji: {
    fontSize: 12,
  },
  mainTabText: {
    fontWeight: '900',
    fontSize: 9,
    letterSpacing: 0.2,
    includeFontPadding: false,
    textAlignVertical: 'center',
  },
  themeSettingRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  actionRow: {
    paddingHorizontal: 20,
    marginVertical: 10,
  },
  cyanBtn: {
    paddingVertical: 14,
    paddingHorizontal: 14,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnText: {
    fontWeight: '900',
    letterSpacing: 0.5,
    fontSize: 11,
  },
  outlineBtn: {
    borderWidth: 1,
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  outlineBtnText: {
    fontWeight: '800',
    letterSpacing: 0.5,
    fontSize: 10,
  },
  modalBtnRow: {
    flexDirection: 'row',
    marginTop: 22,
    gap: 12,
    alignItems: 'stretch',
  },
  modalActionBtn: {
    flex: 1,
    minHeight: 48,
    paddingVertical: 13,
    paddingHorizontal: 14,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalCancelBtn: {
    borderWidth: 1.5,
  },
  modalActionBtnText: {
    fontWeight: '900',
    fontSize: 12,
    letterSpacing: 0.4,
    textAlign: 'center',
    includeFontPadding: false,
  },
  listContainer: {
    paddingHorizontal: 20,
    paddingBottom: 10,
  },
  emptyCard: {
    borderWidth: 1,
    padding: 24,
    borderRadius: 8,
    alignItems: 'center',
    marginTop: 20,
  },
  emptyText: {
    letterSpacing: 1,
    fontSize: 13,
    fontWeight: '800',
  },
  emptySubText: {
    fontSize: 11,
    marginTop: 6,
    textAlign: 'center',
  },
  card: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 16,
    marginBottom: 12,
    shadowColor: '#0284C7',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.06,
    shadowRadius: 4,
    elevation: 2,
  },
  cardInactive: {
    opacity: 0.45,
  },
  cardHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
  },
  timeBadge: {
    alignSelf: 'flex-start',
    marginBottom: 4,
  },
  cardTime: {
    fontWeight: '800',
    letterSpacing: 1,
    fontSize: 13,
  },
  cardTitle: {
    fontWeight: '900',
    fontSize: 17,
    letterSpacing: 1,
  },
  cardBody: {
    marginTop: 8,
  },
  cardSub: {
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.5,
  },
  cardNotes: {
    fontSize: 11,
    fontStyle: 'italic',
    marginTop: 4,
  },
  cardFooterContainer: {
    marginTop: 14,
    gap: 8,
  },
  cardFooterRow: {
    flexDirection: 'row',
    gap: 8,
  },
  smallBtn: {
    flex: 1,
    paddingVertical: 9,
    paddingHorizontal: 4,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  greenBtn: {
    backgroundColor: 'rgba(15, 118, 110, 0.10)',
    borderWidth: 1,
    borderColor: '#0F766E',
  },
  amberBtn: {
    backgroundColor: 'rgba(245, 158, 11, 0.12)',
    borderWidth: 1,
    borderColor: '#F59E0B',
  },
  purpleBtn: {
    backgroundColor: 'rgba(168, 85, 247, 0.12)',
    borderWidth: 1,
    borderColor: '#A855F7',
  },
  blueBtn: {
    backgroundColor: 'rgba(2, 132, 199, 0.12)',
    borderWidth: 1,
    borderColor: '#0284C7',
  },
  redBtn: {
    backgroundColor: 'rgba(239, 68, 68, 0.12)',
    borderWidth: 1,
    borderColor: '#EF4444',
  },
  smallBtnTextGreen: { color: '#0F766E', fontSize: 9, fontWeight: '800', textAlign: 'center' },
  smallBtnTextAmber: { color: '#F59E0B', fontSize: 9, fontWeight: '800', textAlign: 'center' },
  smallBtnTextPurple: { color: '#A855F7', fontSize: 9, fontWeight: '800', textAlign: 'center' },
  smallBtnTextBlue: { color: '#0284C7', fontSize: 9, fontWeight: '800', textAlign: 'center' },
  smallBtnTextRed: { color: '#EF4444', fontSize: 9, fontWeight: '800', textAlign: 'center' },

  statsContainer: {
    paddingHorizontal: 20,
    paddingBottom: 20,
    paddingTop: 4,
  },
  sectionHeaderTitle: {
    fontSize: 12,
    fontWeight: '900',
    letterSpacing: 0.6,
    marginVertical: 8,
  },

  allPeriodsGrid: {
    gap: 8,
  },
  periodSummaryCardCompact: {
    borderWidth: 1,
    borderRadius: 8,
    paddingVertical: 8,
    paddingHorizontal: 12,
  },
  compactTopRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 6,
  },
  periodBadgeTitleCompact: {
    fontSize: 11,
    fontWeight: '900',
    letterSpacing: 0.5,
  },
  periodEntryCountCompact: {
    fontSize: 10,
    fontWeight: '700',
  },
  compactMetricsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  compactMetricCell: {
    flex: 1,
    alignItems: 'center',
  },
  compactVerticalDivider: {
    width: 1,
    height: 24,
  },
  compactMetricValue: {
    fontSize: 15,
    fontWeight: '900',
  },
  compactMetricLabel: {
    fontSize: 8,
    fontWeight: '800',
    letterSpacing: 0.4,
    marginTop: 1,
  },

  bpStatsCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 14,
    marginBottom: 12,
  },
  bpStatsCardCompact: {
    borderWidth: 1,
    borderRadius: 8,
    paddingVertical: 8,
    paddingHorizontal: 12,
  },
  bpStatsTitle: {
    fontSize: 12,
    fontWeight: '900',
    letterSpacing: 0.8,
    marginBottom: 12,
  },
  bpBarContainerCompact: {
    height: 6,
    borderRadius: 3,
    flexDirection: 'row',
    overflow: 'hidden',
    marginBottom: 6,
  },
  bpBarSegment: {
    height: '100%',
  },
  bpPctGridCompact: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },

  accordionHeaderCard: {
    borderWidth: 1,
    borderRadius: 8,
    paddingVertical: 12,
    paddingHorizontal: 14,
    marginTop: 8,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  accordionHeaderTitle: {
    fontSize: 12,
    fontWeight: '900',
    letterSpacing: 0.6,
  },

  logItem: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderWidth: 1,
    borderRadius: 6,
    padding: 12,
    marginBottom: 8,
  },
  logTitle: {
    fontSize: 13,
    fontWeight: '800',
  },
  logDate: {
    fontSize: 10,
    marginTop: 2,
  },
  statusBadge: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 4,
  },
  badgeTaken: { backgroundColor: 'rgba(15, 118, 110, 0.14)' },
  badgeSkipped: { backgroundColor: 'rgba(168, 85, 247, 0.15)' },
  badgeTextTaken: { color: '#0F766E', fontSize: 9, fontWeight: '900' },
  badgeTextSkipped: { color: '#A855F7', fontSize: 9, fontWeight: '900' },

  badgeGreen: { backgroundColor: 'rgba(15, 118, 110, 0.14)' },
  badgeAmber: { backgroundColor: 'rgba(245, 158, 11, 0.15)' },
  badgeRed: { backgroundColor: 'rgba(239, 68, 68, 0.15)' },
  badgeTextGreen: { color: '#0F766E', fontSize: 9, fontWeight: '900' },
  badgeTextAmber: { color: '#F59E0B', fontSize: 9, fontWeight: '900' },
  badgeTextRed: { color: '#EF4444', fontSize: 9, fontWeight: '900' },

  logActionBtn: { padding: 4 },
  statusSelectBtn: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 6,
    paddingVertical: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  developerFooter: {
    borderTopWidth: 1,
    paddingVertical: 10,
    alignItems: 'center',
  },
  developerText: {
    fontSize: 10,
    fontWeight: '600',
  },
  snoozeGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    marginTop: 10,
  },
  snoozeOptionBtn: {
    flex: 1,
    minWidth: '45%',
    backgroundColor: 'rgba(245, 158, 11, 0.15)',
    borderWidth: 1,
    borderColor: '#F59E0B',
    paddingVertical: 14,
    borderRadius: 6,
    alignItems: 'center',
  },
  snoozeOptionText: {
    color: '#F59E0B',
    fontWeight: '900',
  },
  closeModalBtn: {
    borderWidth: 1,
    paddingVertical: 12,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 15,
  },
  closeModalBtnText: {
    fontWeight: '800',
    fontSize: 11,
  },
  modalOverlay: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: 20,
  },
  modalContent: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 20,
  },
  modalTitle: {
    fontWeight: '900',
    fontSize: 15,
  },
  modalSub: {
    fontSize: 12,
    marginTop: 8,
    marginBottom: 12,
  },
  inputLabel: {
    fontSize: 10,
    fontWeight: '800',
    marginTop: 12,
    marginBottom: 4,
  },
  input: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 13,
  },
  textArea: {
    height: 120,
    textAlignVertical: 'top',
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 11,
  },
  guideRow: {
    borderBottomWidth: 1,
    paddingVertical: 10,
  },
  guideHeader: {
    fontSize: 11,
    fontWeight: '900',
    marginBottom: 4,
  },
  guideText: {
    fontSize: 12,
    lineHeight: 18,
  },
});
