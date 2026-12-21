import { defineStore } from 'pinia'
import { useRequestQueueStore } from './requestQueue'
import { unsubscribePush } from '../utils/pushResubscribe'

export const useAuthStore = defineStore('auth', {
    state: () => ({
        token: localStorage.getItem('token'),
        refreshToken: localStorage.getItem('refreshToken'),
        user: JSON.parse(localStorage.getItem('user') || '{}'),
        showLogin: false
    }),

    getters: {
        isAuthenticated: (state) => !!state.token
    },

    actions: {
        login(token, user, refreshToken) {
            this.token = token;
            this.user = user;
            this.showLogin = false;
            localStorage.setItem('token', token);
            localStorage.setItem('user', JSON.stringify(user));
            if (refreshToken) {
                this.refreshToken = refreshToken;
                localStorage.setItem('refreshToken', refreshToken);
            } else {
                this.refreshToken = null;
                localStorage.removeItem('refreshToken');
            }
        },

        logout() {
            const oldToken = this.token;
            // N5: Clear any queued failed requests so a subsequent user cannot replay them
            try {
                useRequestQueueStore().clear();
            } catch (_) {
                // Ignore if Pinia context is unavailable
            }
            // N4: Remove push subscription from backend and browser on shared devices
            unsubscribePush(oldToken);

            this.token = null;
            this.refreshToken = null;
            this.user = {};
            this.showLogin = true;
            localStorage.removeItem('token');
            localStorage.removeItem('refreshToken');
            localStorage.removeItem('user');
        },

        triggerLogin() {
            this.showLogin = true;
        }
    }
})
