<template>
  <div class="view-ticket-view" :class="{ 'is-mobile': ui.isMobile, 'is-narrow': ui.isNarrow }">
    <div class="header">
        <wa-button variant="text" size="small" appearance="outlined" @click="ui.toggleSidebar()">
            <wa-icon name="list" style="font-size: 1.5rem;"></wa-icon>
        </wa-button>
        <wa-button variant="neutral" appearance="outlined" size="small" @click="goBack">
            <wa-icon name="arrow-left"></wa-icon>
        </wa-button>
        <h2>Ticket Details</h2>
        <div class="header-actions">
            <wa-button v-if="undoAction" variant="warning" size="small" appearance="filled" @click="executeUndo">
                 <wa-icon slot="start" name="arrow-counterclockwise"></wa-icon> Undo: {{ undoAction.action }}
            </wa-button>
            <wa-button v-if="canEdit" variant="neutral" size="small" appearance="filled" @click="editTicket">
                 <wa-icon slot="start" name="pencil"></wa-icon> Editieren
            </wa-button>
            <wa-button v-if="canDelete" variant="danger" size="small" appearance="filled" @click="deleteTicket">
                 <wa-icon slot="start" name="x-lg"></wa-icon> Löschen
            </wa-button>
            <wa-button v-if="ticket" variant="neutral" size="small" appearance="outlined" @click="showLogDrawer = true">
                 <wa-icon slot="start" name="clock-history"></wa-icon> Protokoll
            </wa-button>
        </div>
    </div>

    <div v-if="loading" class="loading">
        <wa-spinner></wa-spinner> Lade Ticket...
    </div>

    <div v-else-if="error" class="error">
        {{ error }}
    </div>

    <wa-card v-else-if="ticket" class="ticket-card" with-header with-footer with-footer-actions>
        <div slot="header" class="card-header-content">
            <div class="card-header-top">
                <div class="card-title-group">
                    <wa-tag v-if="ticket.parentTicket" variant="brand" size="small" style="cursor: pointer;" @click="router.push(`/tickets/${encodeURIComponent(ticket.parentTicket)}/view`)">
                        ⮤ {{ ticket.parentTicket }}
                    </wa-tag>
                    
                    <h3 class="card-title-heading">
                        <span class="status-badge-wrap">
                            <wa-tag 
                                id="status-badge"
                                :variant="getStatusColor(ticket)" 
                                size="small"
                                @mouseenter="showHelp = true"
                                @mouseleave="showHelp = false"
                            >
                                {{ getStatusLabel(ticket) }}
                            </wa-tag>
                            <wa-popover id="status-help-popover" for="status-badge" placement="bottom-start" distance="5" :open="showHelp">
                                <div class="popover-content">
                                    <h4>Nächste Aktionen &amp; Zuständigkeiten</h4>
                                    <div v-if="nextActionsWithGroups.length === 0" class="no-actions">
                                        Keine weiteren Aktionen für diesen Status definiert.
                                    </div>
                                    <ul v-else class="actions-list">
                                        <li v-for="act in nextActionsWithGroups" :key="act.name" class="action-item">
                                            <span class="action-badge-container">
                                                <wa-tag 
                                                    :variant="act.optional ? 'neutral' : 'brand'" 
                                                    size="small"
                                                    class="action-tag"
                                                    :class="{ 'is-optional': act.optional }"
                                                >
                                                    {{ act.name }} <span v-if="act.optional" class="optional-label">(optional)</span>
                                                </wa-tag>
                                            </span>
                                            <span class="groups-text">
                                                durch: <strong>{{ act.groups.join(', ') }}</strong>
                                            </span>
                                        </li>
                                    </ul>
                                </div>
                            </wa-popover>
                        </span>
                        <span class="card-title-text">{{ ticket.id }} {{ ticket.title }}</span>
                        <wa-icon 
                            :name="isStarred ? 'star-fill' : 'star'" 
                            :style="{ cursor: 'pointer', color: isStarred ? 'var(--wa-color-warning-50, #eab308)' : 'var(--wa-color-neutral-40, #9ca3af)', fontSize: '1.25rem', verticalAlign: 'middle', marginLeft: '0.35rem' }"
                            :title="isStarred ? 'Favorit entfernen' : 'Zu Favoriten hinzufügen'"
                            @click="toggleStar"
                        ></wa-icon>
                    </h3>
                    
                    <template v-if="ticket.subTickets && ticket.subTickets.length > 0">
                        <wa-tag v-for="sub in ticket.subTickets" :key="sub.id" variant="brand" size="small" style="cursor: pointer;" @click="router.push(`/tickets/${encodeURIComponent(sub.id)}/view`)">
                            ⮡ {{ sub.id }} ({{ getStatusLabel(sub) }})
                        </wa-tag>
                    </template>
                    <RelatedTicketTags :tickets="ticket.relatedTickets" />
                </div>

                <wa-dropdown v-if="allowedSubticketTypes.length > 0" class="subticket-dropdown">
                    <wa-button slot="trigger" size="small" variant="neutral" appearance="outlined">
                        Subticket erstellen <wa-icon name="chevron-down" style="margin-left: 0.5rem;"></wa-icon>
                    </wa-button>
                    <wa-dropdown-item v-for="type in allowedSubticketTypes" :key="type" @click="createSubticket(type)">
                        {{ type }}
                    </wa-dropdown-item>
                </wa-dropdown>
            </div>
            
            <div class="card-header-meta">
                <div><strong>{{ usersStore.getDisplayName(ticket.creator) }}</strong> {{ formatDate(ticket.created) }}</div>
            </div>
        </div>

        <div class="ticket-content">
            <DynamicForm 
                v-if="formFields.length > 0"
                :fields="formFields" 
                :grid="formGrid"
                v-model="ticketData"
            />
            <div v-else class="message">
                Keine weiteren Details verfügbar.
            </div>

            <aside class="comments-sidebar">
                <TicketComments :ticket="ticket" :readonly="!canComment" />
            </aside>
        </div>
                <wa-button slot="footer-actions" size="small" @click="goBack" variant="neutral" appearance="filled">Abbrechen</wa-button>
                <wa-divider slot="footer-actions" orientation="vertical"></wa-divider>
                
                <template v-for="action in getActions(ticket)" :key="action.name">
                    <InlineActionPopover 
                        v-if="action.inline"
                        :ticket="ticket"
                        :action="action"
                        placement="top"
                        @done="fetchData"
                        slot="footer-actions"
                    />
                    <wa-button 
                        v-else
                        slot="footer-actions" 
                        variant="neutral" appearance="plain" class="action"
                        size="small"
                        :loading="executingActionId === (ticket._id + '-' + action.name)"
                        @click="handleAction(ticket, action)"
                    >
                        {{ action.name }}
                    </wa-button>
                </template>
                 <!-- Dummy to force Web Awesome to render the card footer container -->
                <div slot="footer" style="display: none;"></div>
    </wa-card>

    <TicketLogDrawer
      :ticket-id="ticket?._id"
      :ticket-display-id="ticket?.id"
      :open="showLogDrawer"
      @close="showLogDrawer = false"
    />

    <DuplicateTicketDialog
      v-model:open="showDuplicateDialog"
      :ticket="ticket"
      :action="duplicateAction"
      @done="onDuplicateDone"
    />
  </div>
</template>

<script setup>
import { ref, onMounted, computed, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { format } from 'date-fns';
import { useUiStore } from '../stores/ui';
import { useWorkflowStore } from '../stores/workflow';
import { useUsersStore } from '../stores/users';
import { useTicketsStore } from '../stores/tickets';
import { useTicketAccess } from '../composables/useTicketAccess';
import DynamicForm from '../components/DynamicForm.vue';
import TicketComments from '../components/TicketComments.vue';
import InlineActionPopover from '../components/InlineActionPopover.vue';
import TicketLogDrawer from '../components/TicketLogDrawer.vue';
import RelatedTicketTags from '../components/RelatedTicketTags.vue';
import DuplicateTicketDialog from '../components/DuplicateTicketDialog.vue';
import { getReopenRoute } from '../composables/useTicketAccess';
import { toast, confirm, prompt } from '../composables/useToast';

const ui = useUiStore();
const workflow = useWorkflowStore();
const usersStore = useUsersStore();
const ticketsStore = useTicketsStore();

const route = useRoute();
const router = useRouter();
const ticket = ref(null);
const config = computed(() => workflow.config);
const loading = ref(true);
const error = ref(null);
const user = JSON.parse(localStorage.getItem('user') || '{}');
const undoAction = ref(null);
const executingActionId = ref(null);
const showHelp = ref(false);
const showLogDrawer = ref(false);
const showDuplicateDialog = ref(false);
const duplicateAction = ref(null);

const ticketData = ref({});
const formFields = ref([]);
const formGrid = ref([]);

const goBack = () => {
    // Check if we have a robust "previous" state from Vue Router
    // window.history.state.back is set by Vue Router to the *path* of the previous entry if internal
    if (window.history.state && window.history.state.back) {
        router.back();
    } else {
        // If no internal history (Deep Link -> Login -> Here), go to Home
        router.push('/');
    }
};

watch(() => route.params.id, (newId) => {
    if (newId) fetchData();
});

const {
    canEdit, canDelete, canComment, allowedSubticketTypes,
    getStatusColor, getStatusLabel, getActions
} = useTicketAccess(ticket, config, user);

const createSubticket = (type) => {
    router.push({ path: '/tickets/new', query: { type: type, parent: ticket.value.id } });
};

const isStarred = computed(() => {
    if (!ticket.value || !user?.username) return false;
    return Array.isArray(ticket.value.starredBy) && ticket.value.starredBy.includes(user.username);
});

const togglingStar = ref(false);

const toggleStar = async () => {
    if (!ticket.value || !user?.username || togglingStar.value) return;
    togglingStar.value = true;
    const currentlyStarred = isStarred.value;
    if (!Array.isArray(ticket.value.starredBy)) {
        ticket.value.starredBy = [];
    }
    if (currentlyStarred) {
        ticket.value.starredBy = ticket.value.starredBy.filter(u => u !== user.username);
    } else {
        ticket.value.starredBy.push(user.username);
    }
    try {
        await ticketsStore.toggleStar(ticket.value._id, currentlyStarred);
    } catch (err) {
        if (currentlyStarred) {
            ticket.value.starredBy.push(user.username);
        } else {
            ticket.value.starredBy = ticket.value.starredBy.filter(u => u !== user.username);
        }
        toast.error('Favorit konnte nicht aktualisiert werden: ' + (err.response?.data?.message || err.message));
    } finally {
        togglingStar.value = false;
    }
};

const nextActionsWithGroups = computed(() => {
    if (!ticket.value || !config.value || !config.value[ticket.value.type]) return [];
    
    const wf = config.value[ticket.value.type];
    const matchingBlocks = (wf.workflow || []).filter(s => s.states.includes(ticket.value.state));
    const allActions = matchingBlocks.flatMap(block => block.actions || []);
    
    return allActions.map(action => {
        const mappedGroups = (action.groups || []).map(g => {
            if (g === '@creator') return 'Ersteller';
            if (g === '@assignee') return 'Zuständiger';
            return g;
        });
        return {
            name: action.name,
            groups: mappedGroups,
            optional: !!action.optional
        };
    });
});

const fetchData = async () => {
    loading.value = true;
    error.value = null;
    try {
        // Fetch Config and Ticket in parallel
        const [_, loadedTicket] = await Promise.all([
            workflow.fetchConfig(),
            ticketsStore.fetchTicket(route.params.id)
        ]);
        
        if (loadedTicket) {
            ticket.value = loadedTicket;
            prepareForm();
            checkUndo(); 
        } else {
            error.value = "Ticket nicht gefunden.";
        }

    } catch (err) {
        console.error(err);
        error.value = "Fehler beim Laden der Daten.";
    } finally {
        loading.value = false;
    }
};

const checkUndo = async () => {
    try {
        undoAction.value = await ticketsStore.checkUndoable(ticket.value._id);
    } catch (err) {
        console.error("Error checking undo:", err);
    }
};

const executeUndo = async () => {
    if (!await confirm('Willst du die letzte Aktion wirklich rückgängig machen?')) return;
    
    try {
        await ticketsStore.executeUndo(ticket.value._id);
        fetchData();
    } catch (err) {
        toast.error('Undo fehlgeschlagen: ' + (err.response?.data?.message || err.message));
    }
};

const editTicket = () => {
    router.push(`/tickets/${encodeURIComponent(ticket.value.id)}/edit`);
};

const deleteTicket = async () => {
    if (!await confirm('Bist Du sicher, dass Du dieses Ticket löschen möchtest?')) return;
    
    try {
        await ticketsStore.deleteTicket(ticket.value._id);
        router.push('/');
    } catch (err) {
        toast.error('Löschen fehlgeschlagen: ' + (err.response?.data?.message || err.message));
    }
};

const prepareForm = () => {
    if (!ticket.value || !config.value[ticket.value.type]) return;
    
    const wf = config.value[ticket.value.type];
    const fields = wf.fields ? JSON.parse(JSON.stringify(wf.fields)) : [];
    
    // Mark all as readonly
    fields.forEach(f => f.readonly = true);
    fields.forEach(f => { if (f.name === 'badges') f.visible = true; });
    
    formFields.value = fields;
    formGrid.value = wf.grid || [];
    
    // Prepare data
    // Mix standard fields that might be in the form definition with dynamic fields
    ticketData.value = {
        title: ticket.value.title,
        badges: ticket.value.badges,
        description: ticket.value.description,
        assignee: ticket.value.assignee,
        ...ticket.value // includes dynamic fields
    };
};

const formatDate = (dateStr) => format(new Date(dateStr), 'dd.MM.yyyy HH:mm');

const handleAction = async (ticket, action) => {
    if (action.link === 'reopen' || action.reopen) {
        router.push(getReopenRoute(ticket));
    } else if (action.link === 'duplicate' || action.duplicate) {
        duplicateAction.value = action;
        showDuplicateDialog.value = true;
    } else if (action.form === 'read') {
        fetchData();
    } else if (action.form === 'edit') {
        router.push(`/tickets/${encodeURIComponent(ticket.id)}/edit`);
    } else if (action.form) {
        router.push(`/tickets/${encodeURIComponent(ticket.id)}/action/${encodeURIComponent(action.name)}`);
    } else {
        executeActionDirect(ticket, action);
    }
};

const onDuplicateDone = () => {
    fetchData();
};

const executeActionDirect = async (ticketObj, action) => {
    if (executingActionId.value) return; 
    
    const actionId = ticketObj._id + '-' + action.name;
    executingActionId.value = actionId;
    
    try {
        const payload = {
            actionName: action.name
        };

        await ticketsStore.executeAction(ticketObj._id, payload);
        
        // Refresh data
        fetchData();
    } catch (err) {
        console.error(err);
    } finally {
        executingActionId.value = null;
    }
};

onMounted(fetchData);
</script>

<style scoped>
.view-ticket-view {
    max-width: 1600px;
    height: 100%;
    display: flex;
    flex-direction: column;
}
.header {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.75rem;
    flex-shrink: 0;
    margin: 1rem;
}
.header h2 {
    margin: 0;
    white-space: nowrap;
}
.header-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-left: auto;
}
.card-header-content {
    display: flex;
    flex-direction: column;
    width: 100%;
    gap: 0.5rem;
}
.card-header-top {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: flex-start;
    gap: 0.5rem 1rem;
    width: 100%;
}
.card-title-group {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.4rem 1ch;
    flex: 1 1 220px;
    min-width: 0;
}
.card-title-heading {
    margin: 0;
    display: block;
    line-height: 1.4;
    min-width: 0;
    overflow-wrap: anywhere;
}
.status-badge-wrap {
    display: inline-flex;
    align-items: center;
    vertical-align: middle;
    margin-right: 0.6ch;
}
.card-title-text {
    vertical-align: middle;
}
.card-header-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 0.9rem;
}
.ticket-card {
    height: calc(100% - 70px);
    margin: 0 1rem 1rem 1rem;
}
.ticket-card::part(header) {
    display: flex;
    align-items: center;
    justify-content: space-between;
}
.ticket-card::part(body) {
    flex: 1;
    overflow: hidden;
    display: flex;
    flex-direction: column;
}
.ticket-content {
    height: 100%;
    display: flex;
    flex-direction: row;
    gap: 2rem;
    align-items: stretch;
    min-height: 0;
}
.ticket-card::part(footer) {
    flex-wrap: wrap;
    justify-content: end;
    gap: 0.5rem 0.75rem;
}
.dynamic-form {
    height: 100%;
    flex: 2;
    min-width: 0; 
    overflow-y: auto;
    padding-right: 0.5rem;
}
.comments-sidebar {
    height: 100%;
    flex: 1;
    min-width: 0;
    border-left: 1px solid var(--wa-color-neutral-70);
    padding-left: 2rem;
    display: flex;
    flex-direction: column;
    overflow: hidden; 
}
.message {
    padding: 2rem;
    font-size: 1.1rem;
    text-align: center;
    color: var(--wa-color-neutral-20);
}
.loading, .error {
    text-align: center;
    padding: 3rem;
    color: var(--wa-color-neutral-40);
}
.error {
    color: var(--wa-color-danger-20);
}
.is-narrow .ticket-content, .is-mobile .ticket-content {
    flex-direction: column;
    display: flex;
    overflow-y: visible; 
}

.is-narrow .dynamic-form, .is-mobile .dynamic-form {
    flex: none;
    height: auto;
    overflow-y: visible;
    padding-right: 0;
}

.is-narrow .comments-sidebar, .is-mobile .comments-sidebar {
    flex: none;
    height: auto;
    overflow: visible;
    border-left: none;
    border-top: 1px solid var(--wa-color-neutral-70);
    padding-left: 0;
    margin-top: 2rem;
}
.is-mobile {
    height: auto;
    overflow: visible;
}
.is-mobile .ticket-card {
    height: auto;
    margin: 0;
}
.is-mobile .ticket-card::part(body) {
    overflow: visible;
}
.is-mobile wa-card {
    border-radius: 0;
}
.is-mobile .header-actions {
    margin-left: 0;
    width: 100%;
    gap: 0.35rem;
}
.is-narrow .ticket-card h3 {
    font-size: 1rem !important;
}

.popover-content {
    padding: 0.75rem;
    max-width: 350px;
    font-size: 0.85rem;
}
.popover-content h4 {
    margin: 0 0 0.75rem 0;
    font-size: 0.9rem;
    font-weight: 600;
    color: var(--wa-color-neutral-20);
    border-bottom: 1px solid var(--wa-color-neutral-80);
    padding-bottom: 0.25rem;
}
.actions-list {
    list-style: none;
    padding: 0;
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
}
.action-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
}
.action-badge-container {
    display: flex;
    align-items: center;
}
.action-tag {
    font-weight: 600;
}
.action-tag.is-optional {
    font-weight: 500;
    opacity: 0.85;
}
.optional-label {
    font-weight: 400;
    font-size: 0.75rem;
    color: var(--wa-color-neutral-40);
}
.groups-text {
    color: var(--wa-color-neutral-35);
    font-size: 0.8rem;
}
.no-actions {
    color: var(--wa-color-neutral-40);
    font-style: italic;
}
</style>
