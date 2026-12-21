import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import ViewView from './ViewView.vue';
import ActionView from './ActionView.vue';
import NewTicketView from './NewTicketView.vue';
import axios from 'axios';

// Mock UI State
vi.mock('../stores/ui', () => ({
    useUiStore: () => ({
        isNarrow: false,
        isMobile: false,
        toggleSidebar: vi.fn()
    })
}));

// Mock Users Store
vi.mock('../stores/users', () => ({
    useUsersStore: () => ({
        getDisplayName: (username) => username,
        fetchUsersByGroup: async () => [],
        cache: {}
    })
}));

// Mock Router and Route
const mockRoute = { params: { id: 'TKT-1', action: 'bearbeiten' }, query: {} };
const mockRouter = { push: vi.fn(), back: vi.fn(), replace: vi.fn() };
vi.mock('vue-router', () => ({
    useRoute: () => mockRoute,
    useRouter: () => mockRouter,
    onBeforeRouteLeave: vi.fn()
}));

const mockConfig = {
    'TestTicket': {
        fields: [{ name: 'title', label: 'Titel' }],
        access: [{ name: 'comment', groups: ['TestGroup'] }],
        workflow: []
    }
};

// Mock Workflow State — mutable so individual tests can override
let _mockWorkflowConfig = mockConfig;
const _mockFetchDoc = vi.fn(async () => '');

vi.mock('../stores/workflow', () => {
    return {
        useWorkflowStore: () => ({
            get config() { return _mockWorkflowConfig; },
            fetchConfig: async () => _mockWorkflowConfig,
            fetchDoc: _mockFetchDoc
        })
    };
});

// Mock Axios
vi.mock('axios');

// Mock localStorage
const mockUser = { username: 'testuser', groups: ['TestGroup'] };
Object.defineProperty(window, 'localStorage', {
    value: {
        getItem: vi.fn((key) => {
            if (key === 'user') return JSON.stringify(mockUser);
            if (key === 'token') return 'fake-token';
            return null;
        })
    },
    writable: true
});

const mockTicket = {
    _id: 'db123',
    id: 'TKT-1',
    type: 'TestTicket',
    title: 'Test',
    creator: 'otheruser',
    assignee: 'otheruser',
    state: 'neu',
    created: new Date().toISOString()
};

const FormStub = {
    template: '<div class="stub-dynamic-form"></div>',
    props: ['fields']
};

const CommentsStub = {
    template: '<div class="stub-ticket-comments"></div>',
    props: ['ticket', 'readonly']
};

const CardStub = {
    template: '<div class="stub-wa-card"><slot name="header"></slot><slot></slot><slot name="footer-actions"></slot></div>'
};

describe('View Logic & Constraints', () => {

    beforeEach(() => {
        setActivePinia(createPinia());
        vi.clearAllMocks();
        _mockWorkflowConfig = mockConfig;
        // Default axios responses
        axios.get.mockImplementation(async (url) => {
            if (url === '/api/config') return { data: mockConfig };
            if (url === '/api/tickets') return { data: [mockTicket] };
            if (url === '/api/tickets/db123/comments') return { data: [] };
            if (url === '/api/tickets/db123/logs') return { data: [] };
            return { data: [] };
        });
    });

    describe('ViewView.vue', () => {
        it('should force all fields to be readonly', async () => {
            const wrapper = mount(ViewView, {
                global: {
                    stubs: { 'DynamicForm': FormStub, 'TicketComments': CommentsStub, 'wa-card': CardStub, 'wa-button': true, 'wa-icon': true, 'wa-tag': true, 'wa-spinner': true, 'wa-tab-group': true, 'wa-tab-panel': true, 'wa-tab': true }
                }
            });

            // Give it plenty of ticks to resolve nested async/awaits
            await flushPromises();
            await wrapper.vm.$nextTick();
            await wrapper.vm.$nextTick();
            await wrapper.vm.$nextTick();

            const dynForm = wrapper.findComponent(FormStub);
            expect(dynForm.exists()).toBe(true);
            const fieldsPassed = dynForm.props('fields');

            // Should add readonly=true to the title field
            expect(fieldsPassed.length).toBeGreaterThan(0);
            expect(fieldsPassed[0].readonly).toBe(true);
        });

        it('should allow comments if user is in authorized group', async () => {
            const wrapper = mount(ViewView, {
                global: {
                    stubs: { 'DynamicForm': FormStub, 'TicketComments': CommentsStub, 'wa-card': CardStub, 'wa-button': true, 'wa-icon': true, 'wa-tag': true, 'wa-spinner': true, 'wa-tab-group': true, 'wa-tab-panel': true, 'wa-tab': true }
                }
            });

            await new Promise(r => setTimeout(r, 0));
            await wrapper.vm.$nextTick();

            expect(wrapper.vm.canComment).toBe(true);
            const commentsComp = wrapper.findComponent(CommentsStub);
            expect(commentsComp.exists()).toBe(true);
            expect(commentsComp.props('readonly')).toBe(false);
        });

        it('should show comments readonly if user is unauthorized', async () => {
            // Mock user not in 'TestGroup' and not creator/assignee
            localStorage.getItem.mockImplementation((key) => {
                if (key === 'user') return JSON.stringify({ username: 'baduser', groups: [] });
                return null;
            });

            const wrapper = mount(ViewView, {
                global: {
                    stubs: { 'DynamicForm': FormStub, 'TicketComments': CommentsStub, 'wa-card': CardStub, 'wa-button': true, 'wa-icon': true, 'wa-tag': true, 'wa-spinner': true, 'wa-tab-group': true, 'wa-tab-panel': true, 'wa-tab': true }
                }
            });

            await new Promise(r => setTimeout(r, 0));
            await wrapper.vm.$nextTick();

            expect(wrapper.vm.canComment).toBe(false);
            // Reading is not restricted by comment permission
            const commentsComp = wrapper.findComponent(CommentsStub);
            expect(commentsComp.exists()).toBe(true);
            expect(commentsComp.props('readonly')).toBe(true);

            // Restore mock
            localStorage.getItem.mockImplementation((key) => {
                if (key === 'user') return JSON.stringify(mockUser);
                return null;
            });
        });

        it('should not allow comments on closed tickets, even for authorized users', async () => {
            const closedTicket = { ...mockTicket, state: 'geschlossen.erledigt' };
            axios.get.mockImplementation(async (url) => {
                if (url === '/api/tickets') return { data: [closedTicket] };
                return { data: [] };
            });

            const wrapper = mount(ViewView, {
                global: {
                    stubs: { 'DynamicForm': FormStub, 'TicketComments': CommentsStub, 'wa-card': CardStub, 'wa-button': true, 'wa-icon': true, 'wa-tag': true, 'wa-spinner': true, 'wa-tab-group': true, 'wa-tab-panel': true, 'wa-tab': true }
                }
            });

            await new Promise(r => setTimeout(r, 0));
            await wrapper.vm.$nextTick();

            expect(wrapper.vm.canComment).toBe(false);
            const commentsComp = wrapper.findComponent(CommentsStub);
            expect(commentsComp.exists()).toBe(true);
            expect(commentsComp.props('readonly')).toBe(true);
        });

        it('should navigate to the prefilled creation form for reopen actions', async () => {
            const wrapper = mount(ViewView, {
                global: {
                    stubs: { 'DynamicForm': FormStub, 'TicketComments': CommentsStub, 'wa-card': CardStub, 'wa-button': true, 'wa-icon': true, 'wa-tag': true, 'wa-spinner': true, 'wa-tab-group': true, 'wa-tab-panel': true, 'wa-tab': true }
                }
            });
            await flushPromises();

            // Test link: 'reopen'
            await wrapper.vm.handleAction(
                { ...mockTicket, state: 'geschlossen.erledigt' },
                { name: 'wiedereröffnen', groups: ['@creator'], link: 'reopen' }
            );

            expect(mockRouter.push).toHaveBeenCalledWith({ path: '/tickets/new', query: { type: 'TestTicket', reopen: 'TKT-1' } });
            expect(axios.post).not.toHaveBeenCalled();

            // Test legacy reopen: true
            mockRouter.push.mockClear();
            await wrapper.vm.handleAction(
                { ...mockTicket, state: 'geschlossen.erledigt' },
                { name: 'wiedereröffnen', groups: ['@creator'], reopen: true }
            );

            expect(mockRouter.push).toHaveBeenCalledWith({ path: '/tickets/new', query: { type: 'TestTicket', reopen: 'TKT-1' } });
        });
    });

    describe('ActionView.vue', () => {
        // Mock a workflow with an action and forms
        const actionConfig = {
            'TestTicket': {
                fields: [{ name: 'title', label: 'Titel' }],
                workflow: [
                    {
                        states: ['neu'],
                        actions: [{ name: 'bearbeiten', form: 'edit.form' }]
                    }
                ],
                forms: [
                    { name: 'edit.form', fields: [{ name: 'title', readonly: false }, { name: 'comment', label: 'Kommentar' }] }
                ],
                access: [{ name: 'comment', groups: ['TestGroup'] }]
            }
        };

        it('should combine fields from workflow and form without forcing readonly', async () => {
            _mockWorkflowConfig = actionConfig;

            axios.get.mockImplementation(async (url) => {
                if (url === '/api/config') return { data: actionConfig };
                if (url === '/api/tickets') return { data: [mockTicket] };
                return { data: [] };
            });

            const wrapper = mount(ActionView, {
                global: {
                    stubs: { 'DynamicForm': FormStub, 'TicketComments': CommentsStub, 'wa-card': CardStub, 'wa-button': true, 'wa-icon': true, 'wa-tag': true, 'wa-spinner': true }
                }
            });
            await new Promise(r => setTimeout(r, 0));
            await wrapper.vm.$nextTick();

            expect(wrapper.vm.currentFormDef).toBeTruthy();

            const dynForm = wrapper.findComponent(FormStub);
            expect(dynForm.exists()).toBe(true);
            const fieldsPassed = dynForm.props('fields');

            // Form defines 'title' as readonly: false, which overrides the base or leaves it as is
            const titleField = fieldsPassed.find(f => f.name === 'title');
            expect(titleField.readonly).toBe(false);

            const commentField = fieldsPassed.find(f => f.name === 'comment');
            expect(commentField).toBeTruthy();

            // H7: read-only context fields (state, creator, id) remain available for DynamicForm expressions
            expect(wrapper.vm.actionFormData.state).toBe('neu');
            expect(wrapper.vm.actionFormData.creator).toBe('otheruser');
            expect(wrapper.vm.actionFormData.id).toBe('TKT-1');
        });

        it('should NOT auto-execute formless actions on mount and instead require explicit confirmation (M16)', async () => {
            const formlessConfig = {
                'TestTicket': {
                    fields: [{ name: 'title', label: 'Titel' }],
                    workflow: [
                        {
                            states: ['neu'],
                            actions: [{ name: 'genehmigen', groups: ['TestGroup'], script: "ticket.state = 'genehmigt'" }]
                        }
                    ],
                    access: [{ name: 'comment', groups: ['TestGroup'] }]
                }
            };
            _mockWorkflowConfig = formlessConfig;
            mockRoute.params.action = 'genehmigen';

            try {
                axios.get.mockImplementation(async (url) => {
                    if (url === '/api/config') return { data: formlessConfig };
                    if (url === '/api/tickets') return { data: [{ ...mockTicket, __v: 3 }] };
                    return { data: [] };
                });

                const wrapper = mount(ActionView, {
                    global: {
                        stubs: { 'DynamicForm': FormStub, 'TicketComments': CommentsStub, 'wa-card': CardStub, 'wa-button': true, 'wa-icon': true, 'wa-tag': true, 'wa-spinner': true }
                    }
                });
                await flushPromises();
                await wrapper.vm.$nextTick();

                // Must not trigger POST automatically upon opening link
                expect(axios.post).not.toHaveBeenCalled();
                expect(wrapper.text()).toContain('Sicher, dass die Aktion');
                expect(wrapper.text()).toContain('genehmigen');
            } finally {
                mockRoute.params.action = 'bearbeiten';
            }
        });
    });

    describe('NewTicketView.vue & workflow.fetchDoc (H10)', () => {
        it('ignores unknown query type without fetching docs and sanitizes Markdown HTML via DOMPurify', async () => {
            _mockWorkflowConfig = {
                'TestTicket': {
                    fields: [{ name: 'title', label: 'Titel' }],
                    access: [{ name: 'create', groups: ['TestGroup'] }],
                    workflow: []
                }
            };

            // 1. Traversal/unknown ?type=... must not trigger fetchDoc at all
            mockRoute.query = { type: '../../attachments/abc123?' };
            _mockFetchDoc.mockClear();

            const badWrapper = mount(NewTicketView, {
                global: {
                    stubs: { 'DynamicForm': FormStub, 'wa-card': CardStub, 'wa-button': true, 'wa-icon': true, 'wa-tag': true, 'wa-spinner': true, 'wa-select': true, 'wa-option': true, 'wa-divider': true }
                }
            });
            await flushPromises();
            expect(_mockFetchDoc).not.toHaveBeenCalled();
            expect(badWrapper.find('.workflow-info-sidebar').exists()).toBe(false);

            // 2. Known ?type=TestTicket renders Markdown and strips XSS vectors via DOMPurify
            mockRoute.query = { type: 'TestTicket' };
            _mockFetchDoc.mockResolvedValueOnce('# Info\n\n<img src=x onerror="window.__pwn=1"><script>alert(1)</script>');

            const okWrapper = mount(NewTicketView, {
                global: {
                    stubs: { 'DynamicForm': FormStub, 'wa-card': CardStub, 'wa-button': true, 'wa-icon': true, 'wa-tag': true, 'wa-spinner': true, 'wa-select': true, 'wa-option': true, 'wa-divider': true }
                }
            });
            await flushPromises();
            await okWrapper.vm.$nextTick();

            expect(_mockFetchDoc).toHaveBeenCalledWith('TestTicket');
            const sidebarHtml = okWrapper.find('.markdown-body').html();
            expect(sidebarHtml).toContain('<h1>Info</h1>');
            expect(sidebarHtml).not.toContain('onerror');
            expect(sidebarHtml).not.toContain('<script');

            // 3. Real workflow store encodes type parameter with encodeURIComponent
            const actualWorkflowMod = await vi.importActual('../stores/workflow');
            axios.get.mockResolvedValueOnce({ data: '# Safe' });
            const realStore = actualWorkflowMod.useWorkflowStore();
            await realStore.fetchDoc('../../attachments/123');
            expect(axios.get).toHaveBeenCalledWith('/api/config/..%2F..%2Fattachments%2F123/doc');

            mockRoute.query = {};
        });
    });
});
