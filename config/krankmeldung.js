const { startOfDay, isBefore, differenceInBusinessDays } = require('date-fns');

function dringend(ticket) {
  if (isUrgent(ticket.get('dateFrom'))) {
    // Ensure badges array exists
    if (!ticket.badges) ticket.badges = [];
    // Add 'dringend' if not present
    if (!ticket.badges.includes('dringend')) {
      ticket.badges.push('dringend');
    }
    if (ticket.badges.includes('langfristig')) {
      ticket.badges = ticket.badges.filter(badge => badge !== 'langfristig');
    }
  }
}

function isUrgent(dateInput) {
  if (!dateInput) return false;
  const targetDate = startOfDay(new Date(dateInput));
  const today = startOfDay(new Date());

  if (isBefore(targetDate, today) || targetDate.getTime() === today.getTime()) {
    return true;
  }

  const diff = differenceInBusinessDays(targetDate, today);
  return diff < 2;
}

function setBadge(ticket, label, active) {
  if (!ticket.badges) ticket.badges = [];
  const hasBadge = ticket.badges.includes(label);
  if (active && !hasBadge) {
    ticket.badges.push(label);
  } else if (!active && hasBadge) {
    ticket.badges = ticket.badges.filter(badge => badge !== label);
  }
}

function markieren(ticket) {
  const dateFrom = ticket.get('dateFrom');
  const dateUntil = ticket.get('dateUntil');
  const isMultiDay = Boolean(dateFrom && dateUntil && dateFrom !== dateUntil);
  const isExam = ticket.get('exam') === true;

  setBadge(ticket, 'mehrtägig', isMultiDay);
  setBadge(ticket, 'prüfungsrelevant', isExam);
}

module.exports = {
  dringend,
  markieren
};