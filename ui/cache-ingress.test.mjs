import test from 'node:test'
import assert from 'node:assert/strict'
import { cacheContext, cacheBackend, cacheLabels, deleteCacheIngress } from './src/utils/cache-ingress.mjs'

const context = cacheContext({ namespace: 'team', group: 'team.demo', servicePort: '8000' })
const service = (name, namespace = 'team', group = context.group) => ({
    metadata: { name, namespace, labels: { 'w7panel.com/group-name': group } },
    spec: { ports: [{ port: 8000 }] },
})
test('resolve the local Service and keep the full group label', async () => {
    const api = { async get(url, config) {
        assert.equal(config.baseURL, '')
        assert.equal(url, '/panel-api/v1/namespaces/team/appgroups/team.demo/services')
        return { data: { data: [service('external', 'other'), service('other-group', 'team', 'team.other'), service('demo-cache')] } }
    } }
    const backend = await cacheBackend(api, context)
    assert.deepEqual(backend.service, { name: 'demo-cache', port: { number: 8000 } })
    assert.equal(cacheLabels(context.group, backend)['w7panel.com/group-name'], 'team.demo')
    assert.equal(cacheContext({ appgroup: 'old' }).namespace, 'default')
    assert.throws(() => cacheContext({}), /分组/)
})
test('missing, ambiguous or wrong-port Services are rejected', async () => {
    const api = { get: async () => ({ data: [service('one'), service('two')] }) }
    await assert.rejects(cacheBackend(api, context), /唯一/)
    await assert.rejects(cacheBackend(api, { ...context, port: 9000 }), /唯一/)
    assert.equal((await cacheBackend(api, { ...context, serviceName: 'two' })).service.name, 'two')
})
test('delete uses namespace, ownership and current object preconditions', async () => {
    const metadata = { namespace: 'team', name: 'route', uid: 'uid', resourceVersion: '2', labels: { group: 'team.demo' } }
    let deleted = 0
    const api = { get: async () => ({ data: { metadata } }), async delete(url, config) {
        assert.equal(url, '/k8s-proxy/apis/networking.k8s.io/v1/namespaces/team/ingresses/route')
        assert.deepEqual(config.data.preconditions, { uid: 'uid', resourceVersion: '2' })
        deleted++
    } }
    await deleteCacheIngress(api, context, 'route')
    metadata.labels['w7panel.com/group-name'] = 'team.other'
    await assert.rejects(deleteCacheIngress(api, context, 'route'), /归属/)
    api.get = async () => { throw { response: { status: 403 } } }
    await assert.rejects(deleteCacheIngress(api, context, 'route'))
    api.get = async () => { throw { response: { status: 404 } } }
    await deleteCacheIngress(api, context, 'route')
    assert.equal(deleted, 1)
})

test('only default permits a legacy group-only Service, and an explicit label takes precedence', async () => {
    const old = service('legacy', 'default')
    old.metadata.labels = { group: 'old' }
    const api = { get: async () => ({ data: { data: [old] } }) }
    const legacy = cacheContext({ group: 'old' })
    assert.equal((await cacheBackend(api, legacy)).service.name, 'legacy')
    old.metadata.labels['w7panel.com/group-name'] = 'other'
    await assert.rejects(cacheBackend(api, legacy), /唯一/)
    old.metadata.namespace = 'team'
    old.metadata.labels = { group: context.group }
    await assert.rejects(cacheBackend(api, context), /唯一/)
})

test('prefer the local proxy and HTTP service port, skipping deleted, UDP and ExternalName services', async () => {
    const proxy = service('proxy')
    proxy.metadata.labels['allow-proxy'] = 'true'
    proxy.spec.ports = [{ name: 'metrics', port: 8888 }, { name: 'http', port: 80, targetPort: 8000 }]
    const removed = structuredClone(proxy), external = structuredClone(proxy), udp = structuredClone(proxy)
    removed.metadata.deletionTimestamp = '2026-01-01T00:00:00Z'
    external.spec.type = 'ExternalName'
    udp.spec.ports = [{ port: 80, protocol: 'UDP' }]
    const api = { get: async () => ({ data: [removed, external, udp, proxy, service('other')] }) }
    const backend = await cacheBackend(api, { ...context, port: undefined })
    assert.deepEqual(backend.service, { name: 'proxy', port: { number: 80 } })
})
