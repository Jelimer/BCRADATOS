/**
 * tabCripto.js
 * Submódulo de integración de CriptoYa y Rendimientos Fintech:
 * - Tarjeta de Dólar Cripto en Mercado de Cambios (pestaña Dólares).
 * - Tabla comparativa de Cuentas y Billeteras Remuneradas (pestaña Comparador).
 */

import { fetchCriptoYaDolar, fetchUsdtArsFallback, fetchFinanzasRendimientos } from './api.js';
import { clientCache, appState } from './state.js';
import { formatValue, escapeHtml } from './utils.js';
import { showToast } from './ui.js';

export const tabCripto = {
  /**
   * Actualiza los datos de la tarjeta de Dólar Cripto en la pestaña de Mercado de Cambios.
   * @param {Object} [dolarData] Si no se provee, consulta la API directamente.
   */
  async updateDolarCriptoCard(dolarData = null) {
    const card = document.getElementById('cardDolarCripto');
    const valueEl = document.getElementById('dolarCriptoValue');
    const brechaEl = document.getElementById('brechaCriptoValue');

    if (!card || !valueEl) return;

    const applyCriptoDisplay = (venta, oficialRef, isEstimated = false) => {
      if (venta > 0) {
        valueEl.textContent = `$${formatValue(venta)}`;
        appState.dolares.live.cripto = venta;
        if (brechaEl) {
          if (oficialRef > 0) {
            const brechaVal = (((venta - oficialRef) / oficialRef) * 100).toFixed(1);
            brechaEl.textContent = isEstimated ? `Brecha est.: ${brechaVal}%` : `Brecha: ${brechaVal}%`;
          } else {
            brechaEl.textContent = 'Brecha: -%';
          }
        }
      } else {
        valueEl.textContent = '-';
        appState.dolares.live.cripto = 0;
        if (brechaEl) brechaEl.textContent = 'Brecha: -%';
      }
    };

    try {
      let data = dolarData;
      if (!data) {
        const cached = clientCache.get('criptoya_dolar_card');
        if (cached) {
          data = cached;
        } else {
          const res = await fetchCriptoYaDolar();
          data = res.results || res;
          clientCache.set('criptoya_dolar_card', data, 30 * 1000); // 30 segundos TTL
        }
      }

      let venta = Number(data?.cripto?.venta || data?.cripto?.precio || 0);
      let isEstimated = false;

      if (!(venta > 0)) {
        try {
          const usdtRes = await fetchUsdtArsFallback();
          const usdtPrice = Number(
            usdtRes?.arbitraje?.mejorVenta?.precioTotal ||
            usdtRes?.arbitraje?.mejorCompra?.precioTotal ||
            usdtRes?.results?.[0]?.venta ||
            usdtRes?.results?.[0]?.compra ||
            0
          );
          if (usdtPrice > 0) {
            venta = usdtPrice;
          }
        } catch (_) {
          // Continuar hacia cálculo derivado
        }
      }

      if (!(venta > 0)) {
        const ref = Number(
          appState.dolares.live.mep ||
          appState.dolares.live.blueVenta ||
          data?.mep?.venta ||
          data?.blue?.venta ||
          0
        );
        if (ref > 0) {
          venta = Number((ref * 1.02).toFixed(2));
          isEstimated = true;
        }
      }

      const oficialRef = Number(
        appState.dolares.live.oficial ||
        data?.oficial?.venta ||
        data?.oficial?.precio ||
        0
      );

      applyCriptoDisplay(venta, oficialRef, isEstimated);
    } catch (error) {
      console.warn('Error al actualizar tarjeta de Dólar Cripto:', error.message);
      const refMep = Number(appState.dolares.live.mep || appState.dolares.live.blueVenta || 0);
      const fallbackCripto = refMep > 0 ? Number((refMep * 1.02).toFixed(2)) : 0;
      const oficialRef = Number(appState.dolares.live.oficial || 0);
      applyCriptoDisplay(fallbackCripto, oficialRef, true);
    }
  },

  /**
   * Carga y renderiza la tabla de Billeteras Virtuales y Cuentas Remuneradas en el Comparador.
   */
  async loadRendimientos(filterQuery = '') {
    const tbody = document.getElementById('cuentasRemuneradasTableBody');
    if (!tbody) return;

    try {
      let rendimientos = appState.comparador.cuentasRemuneradas;

      if (!rendimientos || rendimientos.length === 0) {
        const cached = clientCache.get('finanzas_rendimientos_ars');
        if (cached && cached.length > 0) {
          rendimientos = cached;
        } else {
          const res = await fetchFinanzasRendimientos('ARS');
          rendimientos = Array.isArray(res) ? res : (res.results || []);
          clientCache.set('finanzas_rendimientos_ars', rendimientos, 10 * 60 * 1000); // 10 min TTL
        }
        appState.comparador.cuentasRemuneradas = rendimientos;
      }

      // Filtrar por término de búsqueda si existe
      const term = filterQuery.toLowerCase().trim();
      let filtered = term
        ? rendimientos.filter(item => 
            (item.nombre && item.nombre.toLowerCase().includes(term)) ||
            (item.entidad && item.entidad.toLowerCase().includes(term))
          )
        : [...rendimientos];

      const sortCfg = appState.comparador.sortState?.cuentasRemuneradas;
      if (sortCfg && sortCfg.key) {
        const dir = sortCfg.dir === 'asc' ? 1 : -1;
        filtered.sort((a, b) => {
          if (sortCfg.key === 'nombre') {
            return String(a.nombre || a.entidad || '').localeCompare(String(b.nombre || b.entidad || ''), 'es') * dir;
          }
          if (sortCfg.key === 'apy') {
            return (Number(a.apy || 0) - Number(b.apy || 0)) * dir;
          }
          if (sortCfg.key === 'mensual') {
            const mA = Number(a.rendimientoMensual || (Number(a.apy || 0) / 12));
            const mB = Number(b.rendimientoMensual || (Number(b.apy || 0) / 12));
            return (mA - mB) * dir;
          }
          if (sortCfg.key === 'tope') {
            return (Number(a.topeBonificado || 0) - Number(b.topeBonificado || 0)) * dir;
          }
          return 0;
        });
      }

      tbody.innerHTML = '';

      if (filtered.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" class="text-center py-4 text-muted">No se encontraron entidades o billeteras disponibles en este momento.</td></tr>';
        return;
      }

      const fragment = document.createDocumentFragment();
      filtered.forEach(item => {
        const tr = document.createElement('tr');
        const apy = Number(item.apy || 0);
        const mensual = Number(item.rendimientoMensual || (apy / 12).toFixed(2));
        const tope = item.topeBonificado 
          ? `Hasta $${formatValue(item.topeBonificado)}` 
          : 'Sin tope informado';
        const nombreSafe = escapeHtml(item.nombre || item.entidad || 'Fintech');
        const topeSafe = escapeHtml(tope);

        tr.innerHTML = `
          <td>
            <div class="fintech-entity-cell">
              <i class="fa-solid fa-wallet fintech-wallet-icon" aria-hidden="true"></i>
              <strong>${nombreSafe}</strong>
            </div>
          </td>
          <td class="text-right font-bold text-success">
            ${apy.toFixed(2)}%
          </td>
          <td class="text-right font-medium">
            ${mensual.toFixed(2)}%
          </td>
          <td class="text-right text-muted cell-sm">
            ${topeSafe}
          </td>
        `;
        fragment.appendChild(tr);
      });
      tbody.appendChild(fragment);
    } catch (error) {
      console.error('Error al cargar rendimientos fintech:', error);
      tbody.innerHTML = '<tr><td colspan="4" class="text-center text-danger py-4">Error al sincronizar rendimientos de billeteras virtuales.</td></tr>';
      showToast('Error al obtener rendimientos de billeteras fintech.', 'warning');
    }
  }
};
