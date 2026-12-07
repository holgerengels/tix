import { describe, it, expect } from 'vitest';
import { getAvailableBadges, getBadgeColorClass, getBadgeVariant } from './badges';

describe('badges.js', () => {
    const mockConfig = {
        Krankmeldung: {
            badges: [
                { label: 'mehrtägig', color: 'yellow' },
                { label: 'prüfungsrelevant', color: 'red' }
            ]
        }
    };

    it('returns default badges when no config is passed', () => {
        const labels = getAvailableBadges().map(b => b.label);
        expect(labels).toContain('dringend');
        expect(labels).toContain('langfristig');
        expect(labels).toContain('wartet');
    });

    it('merges workflow-specific badges without duplicates', () => {
        const labels = getAvailableBadges(mockConfig).map(b => b.label);
        expect(labels).toContain('dringend');
        expect(labels).toContain('mehrtägig');
        expect(labels).toContain('prüfungsrelevant');
    });

    it('resolves CSS color classes and WebAwesome variants for default and workflow badges', () => {
        expect(getBadgeColorClass('dringend', mockConfig)).toBe('badge-red');
        expect(getBadgeColorClass('mehrtägig', mockConfig)).toBe('badge-yellow');
        expect(getBadgeColorClass('prüfungsrelevant', mockConfig)).toBe('badge-red');
        expect(getBadgeColorClass('unbekannt', mockConfig)).toBe('badge-gray');

        expect(getBadgeVariant('mehrtägig', mockConfig)).toBe('warning');
        expect(getBadgeVariant('prüfungsrelevant', mockConfig)).toBe('danger');
        expect(getBadgeVariant('langfristig', mockConfig)).toBe('brand');
        expect(getBadgeVariant('wartet', mockConfig)).toBe('success');
        expect(getBadgeVariant('unbekannt', mockConfig)).toBe('neutral');
    });
});
