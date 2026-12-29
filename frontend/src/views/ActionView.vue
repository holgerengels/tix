<template>
  <div class="action-view" :class="{ 'is-mobile': ui.isMobile, 'is-narrow': ui.isNarrow }">
    <div class="header">
        <wa-button variant="text" size="small" appearance="outlined" @click="ui.toggleSidebar()">
            <wa-icon name="list" style="font-size: 1.5rem;"></wa-icon>
        </wa-button>
        <wa-button variant="neutral" appearance="outlined" size="small" @click="goBack">
            <wa-icon name="arrow-left"></wa-icon>
        </wa-button>
        <h2>{{ actionTitle }}</h2>
        <wa-button v-if="ticket" variant="neutral" size="small" appearance="outlined" @click="showLogDrawer = true" style="margin-left: auto;">
             <wa-icon slot="start" name="clock-history"></wa-icon> Protokoll
        </wa-button>
    </div>

    <div v-if="loading" class="loading">
        <wa-spinner></wa-spinner> Lade Ticket...
    </div>

    <div v-else-if="error" class="error">
        {{ error }}
    </div>

    <wa-card v-else-if="ticket && actionDef" class="ticket-card" with-header with-footer with-footer-actions>
        <div slot="header" class="card-header-content">
            <div class="card-header-top">
                <div class="card-title-group">
                    <wa-tag v-if="ticket.parentTicket" variant="brand" size="small" style="cursor: pointer;" @click="router.push(`/tickets/${encodeURIComponent(ticket.parentTicket)}/view`)">
                        ⮤ {{ ticket.parentTicket }}
                    </wa-tag>
                    
                    <h3 class="card-title-heading">
                        <span class="status-badge-wrap">
                            <wa-tag :variant="getStatusColor(ticket)" size="small">
                                {{ getStatusLabel(ticket) }}
                            </wa-tag>
                        </span>
                        <span class="card-title-text">{{ ticket.id }} {{ ticket.title }}</span>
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
               v-if="currentFormDef && currentFormDef.fields && currentFormDef.fields.length > 0" 
               ref="formRef"
               :action="actionDef ? actionDef.name : null"
               :fields="currentFormDef.fields" 
               :grid="currentFormDef.grid"
               :workflow="config[ticket.type]"
               v-model="actionFormData" 
            />
            <div v-else class="message">
                Sicher, dass die Aktion <strong>{{ actionDef.name }}</strong> ausgeführt werden soll?
            </div>

            <aside class="comments-sidebar">
                <TicketComments ref="commentsRef" :ticket="ticket" :readonly="!canComment" />
            </aside>
        </div>


            <wa-button slot="footer-actions" size="small" @click="goBack" appearance="filled">Abbrechen</wa-button>
            <template v-if="currentFormDef && currentFormDef.actions">
                <wa-divider slot="footer-actions" orientation="vertical"></wa-divider>
                <wa-button
                    slot="footer-actions"
                    variant="brand" appearance="filled-outlined" size="small"
                    v-for="btn in currentFormDef.actions" 
                    :key="btn.name" 
                    type="button"
                    :loading="executing"
                    @click="execute(btn.name)"
                >
                    {{ btn.name }}
                </wa-button>
            </template>
            <wa-button v-else slot="footer-actions" variant="primary" type="button" :loading="executing" @click="execute(null)">Ausführen</wa-button>
            <!-- Dummy to force Web Awesome to render the card footer container -->
            <div slot="footer" style="display: none;"></div>
    </wa-card>

    <TicketLogDrawer
      :ticket-id="ticket?._id"
      :ticket-display-id="ticket?.id"
      :open="showLogDrawer"
      @close="showLogDrawer = false"
    />
  </div>
</template>

<script setup>
import { ref, onMounted, computed, watch } from 'vue';
import { useRoute, useRouter, onBeforeRouteLeave } from 'vue-router';
import { format } from 'date-fns';
import { useUiStore } from '../stores/ui';
import { useUsersStore } from '../stores/users';
import { useWorkflowStore } from '../stores/workflow';
import { useTicketsStore } from '../stores/tickets';
import { useTicketAccess } from '../composables/useTicketAccess';
import { toast, confirm } from '../composables/useToast';

const ui = useUiStore();
const usersStore = useUsersStore();
const workflow = useWorkflowStore();
const ticketsStore = useTicketsStore();
import DynamicForm from '../components/DynamicForm.vue';
import TicketComments from '../components/TicketComments.vue';
import TicketLogDrawer from '../components/TicketLogDrawer.vue';
import RelatedTicketTags from '../components/RelatedTicketTags.vue';
import { validateTicket, computeFills } from '../utils/evaluation';

const route = useRoute();
const router = useRouter();
const ticket = ref(null);
const config = computed(() => workflow.config);
const actionDef = ref(null);
const currentFormDef = ref(null);
const loading = ref(true);
const executing = ref(false);
const error = ref(null);
const isDirty = ref(false);
const user = JSON.parse(localStorage.getItem('user') || '{}');
const commentsRef = ref(null);
const formRef = ref(null);
const showLogDrawer = ref(false);

const {
    canComment, allowedSubticketTypes,
    getStatusColor, getStatusLabel
} = useTicketAccess(ticket, config, user);

const actionFormData = ref({});

const goBack = () => {
    router.back();
};

const createSubticket = (type) => {
    router.push({ path: '/tickets/new', query: { type: type, parent: ticket.value.id } });
};

const fetchData = async () => {
    loading.value = true;
    error.value = null;
    try {
        const [_, loadedTicket] = await Promise.all([
            workflow.fetchConfig(),
            ticketsStore.fetchTicket(route.params.id)
        ]);
        
        if (loadedTicket) {
            ticket.value = loadedTicket;
            prepareAction();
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

const prepareAction = () => {
    if (!ticket.value || !config.value || !config.value[ticket.value.type]) return;
    
    const actionName = route.params.action;
    const wf = config.value[ticket.value.type];
    
    // Find action definition
    // Note: Actions are nested in workflow states.
    // We need to find the action definition that matches the name AND is valid for current state.
    // But route only gives us name. Ideally we search in current state's actions.
    
    const matchingBlocks = wf.workflow.filter(s => s.states.includes(ticket.value.state));
    const allActions = matchingBlocks.flatMap(block => block.actions);
    
    // Also include global edit if applicable (though EditView handles standard edit, 
    // sometimes actions might be named differently or standard edit is disabled/enabled)
    // The requirement says "action-dialog ... replaced by three views", meaning standard Edit logic likely goes to EditView.
    // But if there's an action named 'Review' it goes here.
    
    actionDef.value = allActions.find(a => a.name === actionName);
    
    if (!actionDef.value) {
        error.value = `Aktion '${actionName}' nicht verfügbar für aktuellen Status.`;
        return;
    }

    // Initialize Data: keep read-only ticket metadata (id, type, state, creator, created, updated)
    // in the evaluation context so DynamicForm expressions behave consistently across all views.
    // Only configured form fields are sent back to the server in execute().
    const { _id, __v, log, starredBy, links, subTickets, relatedTickets, ...rest } = ticket.value;
    
    actionFormData.value = { 
        title: ticket.value.title,
        description: ticket.value.description,
        assignee: ticket.value.assignee,
        ...rest 
    };

    // Prepare Form Definition
    currentFormDef.value = null;
    
    if (actionDef.value.form) {
        // Explicit Forms defined in config
        const specificFormDef = wf.forms?.find(f => f.name === actionDef.value.form);
        
        // Base fields from ticket definition - Deep copy
        let fields = wf.fields ? JSON.parse(JSON.stringify(wf.fields)) : [];
        
        if (specificFormDef && specificFormDef.fields) {
            specificFormDef.fields.forEach(sf => {
                const existingIndex = fields.findIndex(f => f.name === sf.name);
                if (existingIndex !== -1) {
                    fields[existingIndex] = { ...fields[existingIndex], ...sf };
                } else {
                    fields.push(sf);
                }
            });
        }

        // Apply default fills for empty fields
        const { defaults } = computeFills(fields, actionFormData.value);
        for (const [key, val] of Object.entries(defaults)) {
            if (actionFormData.value[key] === undefined || actionFormData.value[key] === null || actionFormData.value[key] === '') {
                actionFormData.value[key] = val;
            }
        }

        currentFormDef.value = {
            ...specificFormDef,
            fields: fields,
            grid: (specificFormDef && specificFormDef.grid) ? specificFormDef.grid : wf.grid,
            actions: specificFormDef ? specificFormDef.actions : []
        };
    }

     // Watch for changes after initial load
    setTimeout(() => {
        watch(actionFormData, () => {
            isDirty.value = true;
        }, { deep: true });
    }, 500);
};

const actionTitle = computed(() => {
    return (ticket.value?.type || '') + ' ' + (actionDef.value?.name || 'Aktion');
});

const execute = async (btnName = null) => {
    // Check form validation if action has fields
    if (currentFormDef.value && currentFormDef.value.fields && currentFormDef.value.fields.length > 0) {
        if (formRef.value && !formRef.value.validate(actionDef.value?.name)) {
            return;
        }
    }
    
    executing.value = true;
    error.value = null;
    try {
        if (commentsRef.value && commentsRef.value.hasPendingComment()) {
            await commentsRef.value.sendComment(true);
        }

        const payload = {
            actionName: actionDef.value.name,
            ...(ticket.value.__v !== undefined ? { __v: ticket.value.__v } : {})
        };
        if (currentFormDef.value && Array.isArray(currentFormDef.value.fields)) {
            const cleanFormData = {};
            for (const f of currentFormDef.value.fields) {
                if (f?.name && f.name !== 'state' && Object.prototype.hasOwnProperty.call(actionFormData.value, f.name)) {
                    cleanFormData[f.name] = actionFormData.value[f.name];
                }
            }
            payload.formData = cleanFormData;
        }
        if (btnName) payload.formButtonName = btnName;

        await ticketsStore.executeAction(ticket.value._id, payload);
        
        isDirty.value = false;
        if (window.history.length > 1) {
             router.back();
        } else {
             router.push('/');
        } 
    } catch (err) {
        console.error(err);
    } finally {
        executing.value = false;
    }
};

onBeforeRouteLeave(async (to, from, next) => {
    if (isDirty.value) {
        const answer = await confirm('Änderungen gehen verloren. Willst du die Seite wirklich verlassen?');
        next(answer ? undefined : false);
    } else {
        next();
    }
});

const formatDate = (dateStr) => format(new Date(dateStr), 'dd.MM.yyyy HH:mm');

onMounted(fetchData);
</script>

<style scoped>
.action-view {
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
    min-width: 0;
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

/* Narrow/Mobile state */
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

/* Specific mobile overrides */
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
.is-narrow .ticket-card h3 {
    font-size: 1rem !important;
}
</style>
