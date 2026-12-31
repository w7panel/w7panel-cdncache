const groupKey = 'w7panel.com/group-name'

export function cacheContext(props = window.$wujie?.props || {}) {
    const group = props.appgroup || props.groupName || props.group
    const namespace = props.namespace || 'default'
    if (!group) throw new Error('未获取到缓存应用分组，请从面板打开')
    return {
        group, namespace,
        serviceName: props.serviceName || props.frontend_props?.serviceName,
        port: props.servicePort ?? props.frontend_props?.servicePort,
        ingressApi: `/k8s-proxy/apis/networking.k8s.io/v1/namespaces/${encodeURIComponent(namespace)}/ingresses`,
    }
}

// 原生 Ingress 只能引用同空间 Service。面板的组服务接口也会返回跨空间资源。
export async function cacheBackend(api, { namespace, group, serviceName, port }) {
    const url = `/panel-api/v1/namespaces/${encodeURIComponent(namespace)}/appgroups/${encodeURIComponent(group)}/services`
    const { data } = await api.get(url, { baseURL: '' })
    const items = data?.data ?? data
    if (!Array.isArray(items)) throw new Error('无法读取应用的 Service 列表')
    const candidates = items.filter(({ metadata: meta, spec }) => {
        if (!meta?.name || meta.namespace !== namespace || meta.deletionTimestamp || spec?.type === 'ExternalName') return false
        const owner = meta.labels?.[groupKey] ?? (namespace === 'default' ? meta.labels?.group : undefined)
        if (owner !== group) return false
        if (serviceName && meta.name !== serviceName) return false
        return spec?.ports?.some(p => (p.protocol || 'TCP') === 'TCP' && (!port || p.port === Number(port)))
    })
    const proxy = candidates.filter(s => s.metadata.labels?.['allow-proxy'] === 'true')
    const matches = proxy.length ? proxy : candidates
    if (matches.length !== 1) throw new Error('无法唯一定位当前空间的缓存 Service，请检查分组标签、服务名和端口')
    const service = matches[0]
    const ports = service.spec.ports.filter(p => (p.protocol || 'TCP') === 'TCP' && (!port || p.port === Number(port)))
    const target = ports.length === 1 ? ports[0] : ports.find(p => p.name === 'http')
    if (!target) throw new Error('请指定缓存 Service 的 HTTP 端口')
    return { service: { name: service.metadata.name, port: { number: target.port } } }
}

export function cacheLabels(group, backend) {
    return { [groupKey]: group, group, app: backend.service.name, 'higress.io/resource-definer': 'higress' }
}

export async function deleteCacheIngress(api, context, name) {
    if (!name) return
    if (!/^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/.test(name)) throw new Error('域名入口名称无效')
    const url = `${context.ingressApi}/${encodeURIComponent(name)}`
    try {
        const { data } = await api.get(url, { baseURL: '' })
        const meta = data?.metadata
        const group = meta?.labels?.[groupKey] ?? meta?.labels?.['w7.cc/group-name'] ?? meta?.labels?.group
        if (meta?.namespace !== context.namespace || meta.name !== name || group !== context.group
            || !meta.uid || !meta.resourceVersion) throw new Error('域名入口归属不匹配，已停止删除')
        await api.delete(url, {
            baseURL: '',
            data: { apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid: meta.uid, resourceVersion: meta.resourceVersion } },
        })
    } catch (error) {
        if (error.response?.status !== 404) throw error
    }
}
