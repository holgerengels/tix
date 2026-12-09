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
  markieren
};
