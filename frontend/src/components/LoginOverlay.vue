<template>
  <div class="login-overlay">
    <wa-card class="login-card">
      <h2 slot="header" class="login-title">Anmeldung erforderlich</h2>
      <form class="login-form" @submit.prevent="handleLogin">
        <wa-input 
            label="Anmeldename" 
            v-model="username" 
            required
            autofocus
        ></wa-input>
        <wa-input 
            label="Passwort" 
            type="password" 
            v-model="password" 
            password-toggle 
            required
        ></wa-input>
        <wa-button class="login-submit" type="submit" variant="primary" :loading="loading">Login</wa-button>
      </form>
      <wa-callout v-if="error" variant="danger" class="login-error">
        <wa-icon slot="icon" name="exclamation-octagon"></wa-icon>
        {{ error }}
      </wa-callout>
    </wa-card>
  </div>
</template>

<script setup>
import { ref } from 'vue';
import axios from 'axios';
import { useAuthStore } from '../stores/auth';
import { useRequestQueueStore } from '../stores/requestQueue';

const auth = useAuthStore();
const requestQueue = useRequestQueueStore();

const username = ref('');
const password = ref('');
const loading = ref(false);
const error = ref('');

const handleLogin = async () => {
    loading.value = true;
    error.value = '';
    try {
        const isPwa = window.matchMedia('(display-mode: standalone)').matches;
        const res = await axios.post('/api/login', {
            username: username.value,
            password: password.value,
            isPwa
        });
        
        const previousUsername = (auth.user?.username || '').toLowerCase();
        const newUsername = (res.data.user?.username || '').toLowerCase();

        // Update global auth state
        auth.login(res.data.token, res.data.user, res.data.refreshToken);
        
        // N5: Only retry queued requests if the same user re-authenticated; discard on user switch
        if (previousUsername && previousUsername !== newUsername) {
            requestQueue.clear();
        } else {
            requestQueue.retryAll(res.data.token);
        }
        
    } catch (err) {
        // N29: Never log the raw AxiosError object (contains request body with plaintext password)
        error.value = 'Ungültige Anmeldedaten';
    } finally {
        loading.value = false;
    }
};
</script>

<style scoped>
.login-overlay {
    position: fixed;
    inset: 0;
    width: 100%;
    height: 100vh;
    height: 100dvh;
    padding: 1rem;
    box-sizing: border-box;
    background-color: rgba(0, 0, 0, 0.5);
    backdrop-filter: blur(5px);
    display: flex;
    justify-content: center;
    align-items: center;
    overflow-y: auto;
    z-index: 1000;
}
.login-card {
    width: 100%;
    max-width: 380px;
    box-sizing: border-box;
    box-shadow: 0 4px 20px rgba(0,0,0,0.2);
}
.login-title {
    margin: 0;
    font-size: clamp(1.1rem, 4.5vw, 1.3rem);
    font-weight: 600;
    line-height: 1.3;
}
.login-form {
    display: flex;
    flex-direction: column;
    gap: 0.875rem;
}
.login-submit {
    margin-top: 0.25rem;
}
.login-error {
    margin-top: 1rem;
}
@media (max-width: 420px) {
    .login-overlay {
        padding: 0.75rem;
    }
    .login-card {
        --spacing: 1rem;
    }
    .login-submit {
        width: 100%;
    }
}
</style>
