import { describe, it, expect, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import ObjectArrayEditor from './ObjectArrayEditor.vue';

// Mock Pinia store for users
vi.mock('../stores/users', () => ({
    useUsersStore: () => ({
        getUserData: (username) => {
            if (username === 'hengels') {
                return { employeeId: 'engels' };
            }
            return null;
        },
        getDisplayName: (username) => username
    })
}));

describe('ObjectArrayEditor.vue', () => {
    const field = {
        name: 'participants',
        label: 'Teilnehmer',
        items: {
            fields: [
                { name: 'name', type: 'User' },
                { name: 'email', type: 'Email', default: '{{ lookupUserEmail(name) }}' },
                { name: 'status', type: 'Select', default: 'eingeladen' }
            ]
        }
    };

    it('should not populate skeleton row with unevaluated template expressions', () => {
        const wrapper = mount(ObjectArrayEditor, {
            props: {
                field,
                modelValue: []
            },
            global: {
                stubs: {
                    draggable: {
                        template: '<div class="draggable-stub"><slot name="item" v-for="(element, index) in list" :element="element" :index="index"></slot></div>',
                        props: ['modelValue'],
                        computed: {
                            list() { return this.modelValue; }
                        }
                    },
                    FormField: {
                        template: '<div class="form-field-stub">{{ modelValue }}</div>',
                        props: ['field', 'modelValue']
                    },
                    'wa-icon': true,
                    'wa-button': true
                }
            }
        });

        // Skeleton row should have static default ('eingeladen') but NOT the template string
        const skeletonRow = wrapper.vm.internalList.find(r => r.isSkeleton);
        expect(skeletonRow).toBeDefined();
        expect(skeletonRow.value.status).toBe('eingeladen');
        expect(skeletonRow.value.email).toBeUndefined();
    });

    it('should compute default when subfield changes', async () => {
        const wrapper = mount(ObjectArrayEditor, {
            props: {
                field,
                modelValue: []
            },
            global: {
                stubs: {
                    draggable: {
                        template: '<div class="draggable-stub"><slot name="item" v-for="(element, index) in list" :element="element" :index="index"></slot></div>',
                        props: ['modelValue'],
                        computed: {
                            list() { return this.modelValue; }
                        }
                    },
                    FormField: {
                        template: '<div class="form-field-stub">{{ modelValue }}</div>',
                        props: ['field', 'modelValue']
                    },
                    'wa-icon': true,
                    'wa-button': true
                }
            }
        });

        // Update name in the skeleton row (index 0)
        wrapper.vm.updateSubField(0, 'name', 'hengels');

        // Emitted update should include resolved email
        const emitted = wrapper.emitted('update:modelValue');
        expect(emitted).toBeTruthy();
        const lastEmitted = emitted[emitted.length - 1][0];
        expect(lastEmitted.length).toBe(1);
        expect(lastEmitted[0].name).toBe('hengels');
        expect(lastEmitted[0].email).toBe('engels@valckenburgschule.de');
        expect(lastEmitted[0].status).toBe('eingeladen');
    });

    it('should propagate parent readonly flag to all subfields (H7)', () => {
        const wrapper = mount(ObjectArrayEditor, {
            props: {
                field: { ...field, readonly: true },
                modelValue: [{ name: 'hengels', email: 'engels@valckenburgschule.de', status: 'eingeladen' }]
            },
            global: {
                stubs: {
                    draggable: {
                        template: '<div class="draggable-stub"><slot name="item" v-for="(element, index) in list" :element="element" :index="index"></slot></div>',
                        props: ['modelValue'],
                        computed: {
                            list() { return this.modelValue; }
                        }
                    },
                    FormField: {
                        template: '<div class="form-field-stub" :data-readonly="String(field.readonly)"></div>',
                        props: ['field', 'modelValue']
                    },
                    'wa-icon': true,
                    'wa-button': true
                }
            }
        });

        const subFieldStubs = wrapper.findAll('.form-field-stub');
        expect(subFieldStubs.length).toBe(3);
        subFieldStubs.forEach(stub => {
            expect(stub.attributes('data-readonly')).toBe('true');
        });
    });

    it('renders subfield labels inside row cells for responsive multi-line layout', () => {
        const labeledField = {
            ...field,
            items: {
                fields: [
                    { name: 'name', label: 'Name', type: 'User' },
                    { name: 'email', label: 'E-Mail', type: 'Email' },
                    { name: 'status', label: 'Status', type: 'Select', default: 'eingeladen' }
                ]
            }
        };
        const wrapper = mount(ObjectArrayEditor, {
            props: {
                field: labeledField,
                modelValue: [{ name: 'hengels', email: 'engels@valckenburgschule.de', status: 'eingeladen' }]
            },
            global: {
                stubs: {
                    draggable: {
                        template: '<div class="draggable-stub"><slot name="item" v-for="(element, index) in list" :element="element" :index="index"></slot></div>',
                        props: ['modelValue'],
                        computed: {
                            list() { return this.modelValue; }
                        }
                    },
                    FormField: true,
                    'wa-icon': true,
                    'wa-button': true
                }
            }
        });

        const firstRowLabels = wrapper.findAll('.object-row:not(.is-skeleton) .cell-label').map(el => el.text());
        expect(firstRowLabels).toEqual(['Name', 'E-Mail', 'Status']);
    });
});
