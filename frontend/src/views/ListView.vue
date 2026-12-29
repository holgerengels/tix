<template>
  <div class="list-view" :class="{ 'is-mobile': ui.isMobile }">
    <div class="header">
        <wa-button variant="text" size="small" appearance="outlined" @click="ui.toggleSidebar()">
            <wa-icon name="list" style="font-size: 1.5rem;"></wa-icon>
        </wa-button>
        <h2>{{ pageTitle }}</h2>
        <div class="search-box">
            <wa-icon name="search" class="search-icon"></wa-icon>
            <input
                v-model="searchTerm"
                type="text"
                class="search-input"
                placeholder="Suchen…"
                @keydown.escape="searchTerm = ''"
            />
            <wa-icon v-if="searchTerm" name="x-circle" class="search-clear" @click="searchTerm = ''"></wa-icon>
        </div>
    </div>

    <div class="ticket-list-container">
        <TicketListConfig
            ref="ticketConfigRef"
            @update="handleViewUpdate"
            @fetch="handleFetchRequest"
        >
            <template #actions>
                <!-- Actions specific to ListView could go here, or remain empty if TicketListConfig handles everything -->
            </template>
        </TicketListConfig>

        <wa-spinner v-if="loading"></wa-spinner>
        
        <div v-else-if="tickets.length === 0" class="empty-state">Keine Tickets gefunden.</div>

        <div v-else class="table-container">
            <table class="ticket-table">
            <thead>
                <tr>
                    <th v-for="col in visibleColumns" :key="col.id" :class="{ sortable: col.sortable }" @click="col.sortable ? toggleSort(col.id) : null">
                        {{ col.label }} <span v-if="col.sortable" class="sort-icon">{{ getSortIcon(col.id) }}</span>
                    </th>
                </tr>
            </thead>
            <tbody>
                <tr v-for="ticket in sortedTickets" :key="ticket._id">
                    <td v-for="col in visibleColumns" :key="col.id" :data-label="col.label" :class="{ 'title-cell': col.id === 'title', 'actions-cell': col.id === 'actions', 'has-actions': col.id === 'actions' && getActions(ticket).length > 0 }">
                        <template v-if="col.id === 'id'">
                            <span style="display: inline-flex; align-items: center; gap: 0.35rem;">
                                <wa-icon 
                                    :name="isTicketStarred(ticket) ? 'star-fill' : 'star'" 
                                    :style="{ cursor: 'pointer', color: isTicketStarred(ticket) ? 'var(--wa-color-warning-50, #eab308)' : 'var(--wa-color-neutral-40, #9ca3af)', fontSize: '1.1rem' }"
                                    :title="isTicketStarred(ticket) ? 'Favorit entfernen' : 'Zu Favoriten hinzufügen'"
                                    @click.stop.prevent="toggleTicketStar(ticket)"
                                ></wa-icon>
                                <router-link :to="'/tickets/' + encodeURIComponent(ticket.id) + '/view'" @click.stop class="ticket-link">
                                    {{ ticket.id }}
                                </router-link>
                            </span>
                        </template>
                        <template v-else-if="col.id === 'type'">{{ ticket.type }}</template>
                        <template v-else-if="col.id === 'title'">
                            <span><strong>{{ ticket.title }}</strong>
                                <span v-for="badge in ticket.badges" :key="badge" class="badge-pill" :class="getBadgeColorClass(badge)">
                                    {{ badge }}
                                </span>
                            </span>
                        </template>
                        <template v-else-if="col.id === 'state'">
                            <wa-tag :variant="getStatusColor(ticket)" size="small">{{ getStatusLabel(ticket) }}</wa-tag>
                        </template>
                        <template v-else-if="col.id === 'creator'">{{ usersStore.getDisplayName(ticket.creator) }}</template>
                        <template v-else-if="col.id === 'assignee'">{{ ticket.assignee ? usersStore.getDisplayName(ticket.assignee) : '-' }}</template>
                        <template v-else-if="col.id === 'created'">{{ formatDate(ticket.created) }}</template>
                        <template v-else-if="col.id === 'data'">
                            {{ ticket.summary }}
                        </template>
                        <template v-else-if="col.id === 'actions'">
                            <template v-for="action in getActions(ticket)" :key="action.name">
                                <InlineActionPopover 
                                    v-if="action.inline"
                                    :ticket="ticket"
                                    :action="action"
                                    :placement="ui.isMobile ? 'top' : 'left'"
                                    @done="fetchTickets"
                                />
                                <wa-button 
                                    v-else
                                    size="small"
                                    appearance="plain" class="action"
                                    :loading="executingActionId === (ticket._id + '-' + action.name)"
                                    @click="handleAction(ticket, action)"
                                >
                                    {{ action.name }}
                                </wa-button>
                            </template>
                        </template>
                    </td>
                </tr>
            </tbody>
            </table>
        </div>
    </div>
    <DuplicateTicketDialog
        v-model:open="showDuplicateDialog"
        :ticket="activeDuplicateTicket"
        :action="duplicateAction"
        @done="fetchTickets"
    />
    </div>
</template>

<script setup>
import { ref, onMounted, computed, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { format, subDays, subMonths } from 'date-fns';
import { useUiStore } from '../stores/ui';
import { useWorkflowStore } from '../stores/workflow';
import { useUsersStore } from '../stores/users';
import { useTicketsStore } from '../stores/tickets';
import TicketListConfig from '../components/TicketListConfig.vue';
import InlineActionPopover from '../components/InlineActionPopover.vue';
import DuplicateTicketDialog from '../components/DuplicateTicketDialog.vue';
import { toast, confirm, prompt } from '../composables/useToast';
import { useTicketAccess, getReopenRoute } from '../composables/useTicketAccess';
import { getBadgeColorClass as resolveBadgeColorClass, getBadgeVariant as resolveBadgeVariant } from '../utils/badges';

const ui = useUiStore();
const workflow = useWorkflowStore();
const usersStore = useUsersStore();
const ticketsStore = useTicketsStore();

const route = useRoute();
const router = useRouter();
const config = computed(() => workflow.config);
const user = JSON.parse(localStorage.getItem('user') || '{}');
const tickets = ref([]);
const loading = ref(false);

const dummyTicket = ref(null);
const { getStatusColor, getStatusLabel, getActions: _getRawActions } = useTicketAccess(dummyTicket, config, user);

const fetchParams = ref({});
const visibleColumns = ref([]);
const sort = ref('');
const searchTerm = ref('');

const executingActionId = ref(null);
const showDuplicateDialog = ref(false);
const activeDuplicateTicket = ref(null);
const duplicateAction = ref(null);
const ticketConfigRef = ref(null);

const handleViewUpdate = (payload) => {
    visibleColumns.value = payload.visibleColumns;
    sort.value = payload.sort;
};

const handleFetchRequest = (params) => {
    fetchParams.value = params;
    fetchTickets();
};

const toggleSort = (col) => {
    if (ticketConfigRef.value) {
        ticketConfigRef.value.toggleSort(col);
    }
};

const getSortIcon = (col) => {
    if (sort.value === col) return '↑';
    if (sort.value === '-' + col) return '↓';
    return '↕';
};

const sortedTickets = computed(() => {
    if (!sort.value) return tickets.value;

    const isDesc = sort.value.startsWith('-');
    const sortCol = isDesc ? sort.value.substring(1) : sort.value;
    const direction = isDesc ? -1 : 1;

    return [...tickets.value].sort((a, b) => {
        let valA = '';
        let valB = '';

        if (sortCol === 'id') {
            valA = a.id || 0;
            valB = b.id || 0;
            return (valA - valB) * direction;
        } else if (sortCol === 'type') {
            valA = a.type || '';
            valB = b.type || '';
        } else if (sortCol === 'title') {
            valA = a.title || '';
            valB = b.title || '';
        } else if (sortCol === 'state') {
            valA = getStatusLabel(a);
            valB = getStatusLabel(b);
        } else if (sortCol === 'creator') {
            valA = a.creator || '';
            valB = b.creator || '';
        } else if (sortCol === 'assignee') {
            valA = a.assignee || '';
            valB = b.assignee || '';
        } else if (sortCol === 'created') {
            valA = a.created || '';
            valB = b.created || '';
        } else if (sortCol === 'data') {
            valA = a.summary || '';
            valB = b.summary || '';
        }
        
        if (typeof valA === 'string' && typeof valB === 'string') {
            return valA.localeCompare(valB) * direction;
        }
        return 0;
    });
});






const currentFilter = computed(() => route.query.filter || 'my');

let lastRequestId = 0;
let debounceTimer = null;

const pageTitle = computed(() => {
    switch(currentFilter.value) {
        case 'my': return 'Meine Tickets';
        case 'assigned': return 'Mir zugewiesen';
        case 'starred': return 'Favoriten';
        case 'all': return 'Alle Tickets';
        default: return 'Tickets';
    }
});

const isTicketStarred = (ticket) => {
    return Array.isArray(ticket.starredBy) && ticket.starredBy.includes(user?.username);
};

const toggleTicketStar = async (ticket) => {
    if (!ticket || !user?.username) return;
    const currentlyStarred = isTicketStarred(ticket);
    if (!Array.isArray(ticket.starredBy)) {
        ticket.starredBy = [];
    }
    if (currentlyStarred) {
        ticket.starredBy = ticket.starredBy.filter(u => u !== user.username);
    } else {
        ticket.starredBy.push(user.username);
    }
    try {
        await ticketsStore.toggleStar(ticket._id, currentlyStarred);
        if (currentFilter.value === 'starred' && currentlyStarred) {
            tickets.value = tickets.value.filter(t => t._id !== ticket._id);
        }
    } catch (err) {
        if (currentlyStarred) {
            ticket.starredBy.push(user.username);
        } else {
            ticket.starredBy = ticket.starredBy.filter(u => u !== user.username);
        }
        toast.error('Favorit konnte nicht aktualisiert werden: ' + (err.response?.data?.message || err.message));
    }
};

const fetchTickets = async () => {
    if (debounceTimer) {
        clearTimeout(debounceTimer);
    }
    loading.value = true;
    
    debounceTimer = setTimeout(async () => {
        const requestId = ++lastRequestId;
        
        try {
            const params = {
                filter: currentFilter.value,
                ...fetchParams.value
            };
            const term = searchTerm.value.trim();
            if (term) params.search = term;

            const [_, data] = await Promise.all([
                workflow.fetchConfig(),
                ticketsStore.fetchTickets(params)
            ]);
            
            if (requestId === lastRequestId) {
                tickets.value = data;
                loading.value = false;
            }
        } catch (err) {
            console.error(err);
             if (requestId === lastRequestId) {
                loading.value = false;
            }
        }
    }, 300);
};

const getBadgeColorClass = (badge) => resolveBadgeColorClass(badge, config.value);

const getBadgeVariant = (badge) => resolveBadgeVariant(badge, config.value);

const formatDate = (dateStr) => format(new Date(dateStr), 'dd.MM.yyyy HH:mm');



const getActions = (ticket) => {
    const authorizedActions = _getRawActions(ticket);

    if (currentFilter.value === 'assigned') {
        const actions = authorizedActions.filter(a => !a.optional);
        return actions.map(processAction);
    } else if (currentFilter.value === 'my') {
        const actions = authorizedActions.filter(a => a.optional === true);
        return actions.map(processAction);
    }
    
    return authorizedActions.map(processAction);
};

const processAction = (action) => {
    // Add unique ID for popover checking
    return { ...action, _id: action.name };
};

const executeAction = async (ticket, action) => {
    // ... existing logic ...
    const actionId = ticket._id + '-' + action.name;
    
    // Allow re-entry if we are already "executing" this specific action (e.g. from confirmActionComment)
    if (executingActionId.value && executingActionId.value !== actionId) return; 
    
    executingActionId.value = actionId;
    
    try {
        const payload = {
            actionName: action.name
        };

        await ticketsStore.executeAction(ticket._id, payload);
        
        // Refresh list
        fetchTickets();
    } catch (err) {
        console.error(err);
    } finally {
        executingActionId.value = null;
    }
};

const handleAction = async (ticket, action) => {
    if (action.link === 'reopen' || action.reopen) {
        router.push(getReopenRoute(ticket));
    } else if (action.link === 'duplicate' || action.duplicate) {
        activeDuplicateTicket.value = ticket;
        duplicateAction.value = action;
        showDuplicateDialog.value = true;
    } else if (action.form === 'read') {
        router.push(`/tickets/${encodeURIComponent(ticket.id)}/view`);
    } else if (action.form === 'edit') {
        router.push(`/tickets/${encodeURIComponent(ticket.id)}/edit`);
    } else if (action.form) {
        router.push(`/tickets/${encodeURIComponent(ticket.id)}/action/${encodeURIComponent(action.name)}`);
    } else {
        // Direct execution
        executeAction(ticket, action);
    }
};

watch(currentFilter, () => {
    // Current filter is handled by TicketView now. TicketView will emit @fetch when it detects a change.
});

let searchDebounce = null;
watch(searchTerm, () => {
    if (searchDebounce) clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => fetchTickets(), 300);
});

// Config loading and ticket fetching are handled by fetchTickets() via Promise.all
// TicketListConfig emits @fetch on mount, which triggers fetchTickets()
</script>

<style scoped>
.list-view {
    height: 100%;
    display: flex;
    flex-direction: column;
}
.header {
    display: flex;
    align-items: center;
    gap: 1rem;
    margin: 1rem;
    flex-shrink: 0;
}
.header h2 {
    margin: 0;
    white-space: nowrap;
}
.search-box {
    margin-left: auto;
    position: relative;
    display: flex;
    align-items: center;
    min-width: 0;
}
.search-icon {
    position: absolute;
    left: 0.6rem;
    font-size: 0.95rem;
    color: var(--wa-color-neutral-50);
    pointer-events: none;
}
.search-input {
    box-sizing: border-box;
    font-family: inherit;
    padding: 0.35rem 1.85rem 0.35rem 1.9rem;
    border: 1px solid var(--wa-color-neutral-80);
    border-radius: var(--wa-border-radius-medium);
    font-size: 0.9rem;
    outline: none;
    width: 220px;
    max-width: 100%;
    transition: border-color 0.2s, width 0.25s, box-shadow 0.2s;
    background: white;
}
.search-input:focus {
    border-color: var(--wa-color-brand-50);
    box-shadow: 0 0 0 2px var(--wa-color-brand-90);
    width: 260px;
}
.search-input::placeholder {
    color: var(--wa-color-neutral-60);
}
.search-clear {
    position: absolute;
    right: 0.5rem;
    font-size: 1rem;
    color: var(--wa-color-neutral-50);
    cursor: pointer;
    transition: color 0.2s;
}
.search-clear:hover {
    color: var(--wa-color-neutral-20);
}
.ticket-list-container {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    height: calc(100% - 82px);
    margin: 0 1rem 1rem 1rem;
}

.table-container {
    width: 100%;
    height: 100%;
    overflow: auto;
}

.ticket-table {
    width: 100%;
    border-collapse: separate;
    border-spacing: 0;
    background: white;
    box-shadow: var(--wa-shadow-x-small);
    border-radius: var(--wa-border-radius-large);
    border: 1px solid var(--wa-color-neutral-90);
}

.ticket-table th, .ticket-table td {
    padding: 0.5rem 1rem;
    text-align: left;
    border-bottom: 1px solid var(--wa-color-neutral-90);
    vertical-align: middle;
}

.ticket-table th {
    background-color: var(--wa-color-neutral-95);
    font-weight: 600;
    color: var(--wa-color-neutral-30);
    text-transform: uppercase;
    font-size: 0.8rem;
    position: sticky;
    top: 0;
    z-index: 10;
    user-select: none;
    white-space: nowrap;
    border-bottom: 1px solid var(--wa-color-neutral-80);
}

.ticket-table th:first-child {
    border-top-left-radius: var(--wa-border-radius-large);
}

.ticket-table th:last-child {
    border-top-right-radius: var(--wa-border-radius-large);
}
.ticket-table th.sortable {
    cursor: pointer;
}
.ticket-table th.sortable:hover {
    background-color: var(--wa-color-neutral-80);
}
.sort-icon {
    font-size: 1em;
    margin-left: 0.2rem;
}

.ticket-table tr {
    transition: background-color 0.2s;
}

.ticket-table tr:hover {
    background-color: var(--wa-color-brand-90);
}

.ticket-table tr:last-child td {
    border-bottom: none;
}

.dynamic-data {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
}

.data-item {
    font-size: 0.9em;
    padding: 0;
    white-space: nowrap;
    line-height: 1;
    color: var(--wa-color-neutral-30);
}
.actions-cell wa-button {
    margin-right: 0;
    margin-left: -0.5rem;
}

.empty-state {
    padding: 3rem;
    text-align: center;
    color: var(--wa-color-neutral-40);
    background: white;
    border-radius: var(--wa-border-radius-large);
    border: 1px dashed var(--wa-color-neutral-60);
}

.ticket-link {
    text-decoration: none;
    white-space: nowrap;
    font-weight: 600;
    cursor: pointer;
    transition: opacity 0.2s;
}
.ticket-link:hover {
    opacity: 0.8;
    text-decoration: underline;
}
[data-label=Typ] {
    white-space: nowrap;
}

.badges-container {
    display: inline-flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-left: 8px;
    vertical-align: middle;
}

.badge-pill {
    font-size: 0.75rem;
    padding: 2px 6px;
    border-radius: 9999px;
    font-weight: 500;
    line-height: 1;
    border: 1px solid transparent;
    margin-left: 1ch;
}

.badge-red {
    background-color: #fee2e2;
    color: #991b1b;
    border-color: #fecaca;
}

.badge-yellow {
    background-color: #fef3c7;
    color: #92400e;
    border-color: #fde68a;
}

.badge-blue {
    background-color: #dbeafe;
    color: #1e40af;
    border-color: #bfdbfe;
}

.badge-green {
    background-color: #dcfce7;
    color: #166534;
    border-color: #bbf7d0;
}

.badge-gray {
    background-color: #f3f4f6;
    color: #374151;
    border-color: #e5e7eb;
}

.saved-filters {
    padding: 0 1.5rem 1rem 1.5rem;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
}

.saved-filters-label {
    font-size: 0.85rem;
    color: var(--wa-color-neutral-40);
    margin-right: 0.5rem;
}

.saved-filter-tag {
    cursor: pointer;
    transition: all 0.2s;
}

.saved-filter-tag:hover {
    transform: translateY(-1px);
    box-shadow: var(--wa-shadow-small);
}

/* Mobile Styles using .is-mobile class */
.is-mobile .header {
    margin: 1rem;
}

.is-mobile .ticket-table {
    display: block;
    background: transparent;
    box-shadow: none;
    border: none;
}

.is-mobile .ticket-table thead {
    display: none;
}

.is-mobile .ticket-table tbody {
    display: flex;
    flex-direction: column;
    gap: 1rem;
}

.is-mobile .ticket-table tr {
    display: flex;
    flex-direction: column;
    background: white;
    border: 1px solid var(--wa-color-neutral-80);
    border-radius: var(--wa-border-radius-large);
    box-shadow: var(--wa-shadow-small);
    padding: 1rem;
    gap: 0.5rem;
}

.is-mobile .ticket-table td {
    display: grid;
    grid-template-columns: 100px minmax(0, 1fr);
    align-items: flex-start;
    justify-items: start;
    padding: 0.25rem 0;
    border: none;
    text-align: left;
    white-space: normal;
}

/* Wrap long titles so the badges behind them stay visible */
.is-mobile .ticket-table td.title-cell > span {
    display: block;
    max-width: 100%;
    overflow-wrap: anywhere;
}

.is-mobile .ticket-table .badge-pill {
    display: inline-block;
    white-space: nowrap;
}

.is-mobile .ticket-table td::before {
    content: attr(data-label);
    font-weight: 600;
    color: var(--wa-color-neutral-30);
    margin-right: 1rem;
    flex-shrink: 0;
    font-size: 0.85rem;
    margin-top: 0.1rem;
}

.is-mobile .ticket-table td.actions-cell {
    display: none;
}

.is-mobile .ticket-table td.actions-cell.has-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-top: 0.5rem;
    padding-top: 0.75rem;
    border-top: 1px solid var(--wa-color-neutral-80);
    justify-content: flex-start;
}

.is-mobile .ticket-table td.actions-cell::before {
    content: none;
}

/* Actions content wrapper to align buttons */
.is-mobile .actions-cell wa-button {
    margin: 0;
}

.popover-card {
    --padding: 0;
    min-width: 300px;
}

.popover-content {
    background: white;
    border: 1px solid var(--wa-color-neutral-80);
    border-radius: var(--wa-border-radius-medium);
    padding: 1rem;
    box-shadow: var(--wa-shadow-large);
    min-width: 250px;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
}
.popover-actions {
    display: flex;
    justify-content: flex-end;
    margin-top: 1rem;
    gap: 1.5rem;
}
.is-mobile .header {
    flex-wrap: nowrap;
}
.is-mobile .header h2 {
    font-size: clamp(0.95rem, 3.8vw, 1.15rem);
    font-weight: 500;
    flex-shrink: 0;
}
.is-mobile .search-box {
    flex: 1 1 100px;
    max-width: 175px;
    min-width: 95px;
}
.is-mobile .search-input,
.is-mobile .search-input:focus {
    width: 100%;
    font-size: 16px; /* iOS Safari zooms in on focus below 16px */
    padding: 0.32rem 1.65rem 0.32rem 1.75rem;
}
.is-mobile .ticket-list-container {
    margin: 0 0.75rem 0.75rem 0.75rem;
    height: auto;
}
</style>
