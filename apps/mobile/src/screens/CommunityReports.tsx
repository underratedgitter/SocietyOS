import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import type { CursorPage, ExpenseSummary, PollView } from '../../../../packages/shared-types/src';
import { api } from '../api/client';
import { colors } from '../styles/theme';

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const money = (minor: number) => inr.format(minor / 100);
const pollStatuses = { SCHEDULED: 'Scheduled', OPEN: 'Open', CLOSED: 'Closed' };

export function CommunityReports({ societyId, flatId, timezone }: { societyId: string; flatId: string; timezone: string }) {
  const [polls, setPolls] = useState<CursorPage<PollView>>();
  const [cursor, setCursor] = useState<string>();
  const [pollError, setPollError] = useState('');
  const [month, setMonth] = useState(() => new Intl.DateTimeFormat('sv-SE', { timeZone: timezone }).format(new Date()).slice(0, 7));
  const [summary, setSummary] = useState<ExpenseSummary>();
  const [summaryError, setSummaryError] = useState('');
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let active = true;
    setPollError('');
    api.listPolls(societyId, flatId, cursor)
      .then((page) => {
        if (!active) return;
        setPolls((current) => ({ ...page, items: cursor ? [...(current?.items ?? []), ...page.items] : page.items }));
      })
      .catch((error: unknown) => {
        if (active) setPollError(error instanceof Error ? error.message : 'Could not load polls.');
      });
    return () => { active = false; };
  }, [societyId, flatId, cursor, version]);

  useEffect(() => {
    let active = true;
    setSummaryError('');
    api.expenseSummary(societyId, month)
      .then((data) => { if (active) setSummary(data); })
      .catch((error: unknown) => {
        if (active) setSummaryError(error instanceof Error ? error.message : 'Could not load the summary.');
      });
    return () => { active = false; };
  }, [societyId, month, version]);

  function moveMonth(increment: number) {
    const date = new Date(`${month}-01T00:00:00Z`);
    date.setUTCMonth(date.getUTCMonth() + increment);
    if (date.getUTCFullYear() >= 1000 && date.getUTCFullYear() <= 9999) setMonth(date.toISOString().slice(0, 7));
  }

  return (
    <View style={styles.section}>
      <Pressable accessibilityRole="button" onPress={() => { setPolls(undefined); setCursor(undefined); setVersion((value) => value + 1); }}>
        <Text style={styles.action}>Refresh community reports</Text>
      </Pressable>
      <Text accessibilityRole="header" style={styles.heading}>Polls</Text>
      {pollError ? <Text accessibilityRole="alert">{pollError}</Text> : !polls ? <ActivityIndicator /> : (
        <>
          {polls.items.length === 0 && <Text>No polls available.</Text>}
          {polls.items.map((poll) => (
            <View key={poll.id} style={styles.card}>
              <Text style={styles.title}>{poll.question}</Text>
              <Text>{pollStatuses[poll.status]} · {new Date(
                poll.status === 'SCHEDULED' ? poll.opensAt : poll.closedAt ?? poll.closesAt,
              ).toLocaleString()}</Text>
              {poll.options.map((option, index) => (
                <Text key={option}>{option}{poll.results ? `: ${poll.results[index]}` : ''}</Text>
              ))}
              {!poll.results && <Text>{poll.liveResults ? 'Results available when voting opens.' : 'Results available after closing.'}</Text>}
            </View>
          ))}
          {polls.nextCursor && polls.nextCursor !== cursor && (
            <Pressable accessibilityRole="button" onPress={() => setCursor(polls.nextCursor ?? undefined)}>
              <Text style={styles.action}>More polls</Text>
            </Pressable>
          )}
        </>
      )}
      <Text accessibilityRole="header" style={styles.heading}>Society finances</Text>
      <View style={styles.monthRow}>
        <Pressable accessibilityRole="button" onPress={() => moveMonth(-1)}><Text style={styles.action}>Previous month</Text></Pressable>
        <Text>{month}</Text>
        <Pressable accessibilityRole="button" onPress={() => moveMonth(1)}><Text style={styles.action}>Next month</Text></Pressable>
      </View>
      {summaryError ? <Text accessibilityRole="alert">{summaryError}</Text> : summary?.month !== month ? <ActivityIndicator /> : (
        <View style={styles.card}>
          <Text>Maintenance income · {money(summary.incomeMinor)}</Text>
          <Text>Total expenses · {money(summary.expenseMinor)}</Text>
          <Text>Net balance · {money(summary.balanceMinor)}</Text>
          {summary.categories.length > 0 && <Text style={styles.title}>Expenses by category</Text>}
          {summary.categories.map((item) => <Text key={item.category}>{item.category} · {money(item.amountMinor)}</Text>)}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: 12, marginBottom: 20 },
  heading: { color: colors.ink, fontSize: 20, fontWeight: '700' },
  title: { color: colors.ink, fontWeight: '700' },
  card: { backgroundColor: '#fff', borderColor: colors.borderStrong, borderWidth: 1, borderRadius: 12, gap: 6, padding: 14 },
  action: { color: colors.ink, textDecorationLine: 'underline', fontWeight: '600', paddingVertical: 8 },
  monthRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 },
});
