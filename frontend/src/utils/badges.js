export const DEFAULT_BADGES = [
    { label: 'dringend', color: 'red' },
    { label: 'langfristig', color: 'blue' },
    { label: 'wichtig', color: 'red' },
    { label: 'unwichtig', color: 'blue' },
    { label: 'eskaliert', color: 'red' },
    { label: 'obsolet', color: 'green' },
    { label: 'wartet', color: 'green' }
];

const COLOR_TO_VARIANT = { red: 'danger', yellow: 'warning', blue: 'brand', green: 'success', gray: 'neutral' };

export function getAvailableBadges(config = null) {
    const map = new Map(DEFAULT_BADGES.map(b => [b.label, b]));
    for (const wf of Object.values(config || {})) {
        for (const b of (wf?.badges || [])) {
            if (b?.label) map.set(b.label, { label: b.label, color: COLOR_TO_VARIANT[b.color] ? b.color : 'gray' });
        }
    }
    return Array.from(map.values());
}

const getBadgeColor = (label, config) =>
    getAvailableBadges(config).find(b => b.label === label)?.color || 'gray';

export const getBadgeColorClass = (label, config) => `badge-${getBadgeColor(label, config)}`;
export const getBadgeVariant = (label, config) => COLOR_TO_VARIANT[getBadgeColor(label, config)];
