import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { config } from '../config.ts'
import { browse, xml } from './content.ts'
import { CD_SERVICE, CM_SERVICE, DEVICE_TYPE, SERVER_HEADER } from './ssdp.ts'

/**
 * The HTTP half of the UPnP MediaServer: the device description a TV fetches
 * after discovery, the two service descriptions (SCPDs), SOAP control for
 * browsing, and event subscription -- which is accepted and then ignored,
 * since nothing here changes underneath the TV mid-session.
 */

function baseUrl(request: FastifyRequest): string {
  const host = request.headers.host ?? `${config.dlna.host ?? '127.0.0.1'}:${config.port}`
  return `http://${host}`
}

// ------------------------------------------------------------ descriptions

function deviceXml(uuid: string, base: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<root xmlns="urn:schemas-upnp-org:device-1-0" xmlns:dlna="urn:schemas-dlna-org:device-1-0">
  <specVersion><major>1</major><minor>0</minor></specVersion>
  <device>
    <deviceType>${DEVICE_TYPE}</deviceType>
    <friendlyName>${xml(config.dlna.name)}</friendlyName>
    <manufacturer>Marquee</manufacturer>
    <manufacturerURL>${xml(base)}/</manufacturerURL>
    <modelDescription>Marquee media server</modelDescription>
    <modelName>Marquee</modelName>
    <modelNumber>0.1</modelNumber>
    <modelURL>${xml(base)}/</modelURL>
    <serialNumber>${uuid}</serialNumber>
    <UDN>uuid:${uuid}</UDN>
    <dlna:X_DLNADOC>DMS-1.50</dlna:X_DLNADOC>
    <presentationURL>${xml(base)}/</presentationURL>
    <serviceList>
      <service>
        <serviceType>${CD_SERVICE}</serviceType>
        <serviceId>urn:upnp-org:serviceId:ContentDirectory</serviceId>
        <SCPDURL>/dlna/cd.xml</SCPDURL>
        <controlURL>/dlna/cd/control</controlURL>
        <eventSubURL>/dlna/cd/event</eventSubURL>
      </service>
      <service>
        <serviceType>${CM_SERVICE}</serviceType>
        <serviceId>urn:upnp-org:serviceId:ConnectionManager</serviceId>
        <SCPDURL>/dlna/cm.xml</SCPDURL>
        <controlURL>/dlna/cm/control</controlURL>
        <eventSubURL>/dlna/cm/event</eventSubURL>
      </service>
    </serviceList>
  </device>
</root>`
}

const CD_SCPD = `<?xml version="1.0" encoding="utf-8"?>
<scpd xmlns="urn:schemas-upnp-org:service-1-0">
  <specVersion><major>1</major><minor>0</minor></specVersion>
  <actionList>
    <action><name>Browse</name><argumentList>
      <argument><name>ObjectID</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_ObjectID</relatedStateVariable></argument>
      <argument><name>BrowseFlag</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_BrowseFlag</relatedStateVariable></argument>
      <argument><name>Filter</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Filter</relatedStateVariable></argument>
      <argument><name>StartingIndex</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Index</relatedStateVariable></argument>
      <argument><name>RequestedCount</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument>
      <argument><name>SortCriteria</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_SortCriteria</relatedStateVariable></argument>
      <argument><name>Result</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Result</relatedStateVariable></argument>
      <argument><name>NumberReturned</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument>
      <argument><name>TotalMatches</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument>
      <argument><name>UpdateID</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_UpdateID</relatedStateVariable></argument>
    </argumentList></action>
    <action><name>GetSearchCapabilities</name><argumentList>
      <argument><name>SearchCaps</name><direction>out</direction><relatedStateVariable>SearchCapabilities</relatedStateVariable></argument>
    </argumentList></action>
    <action><name>GetSortCapabilities</name><argumentList>
      <argument><name>SortCaps</name><direction>out</direction><relatedStateVariable>SortCapabilities</relatedStateVariable></argument>
    </argumentList></action>
    <action><name>GetSystemUpdateID</name><argumentList>
      <argument><name>Id</name><direction>out</direction><relatedStateVariable>SystemUpdateID</relatedStateVariable></argument>
    </argumentList></action>
  </actionList>
  <serviceStateTable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_ObjectID</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_Result</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_BrowseFlag</name><dataType>string</dataType>
      <allowedValueList><allowedValue>BrowseMetadata</allowedValue><allowedValue>BrowseDirectChildren</allowedValue></allowedValueList></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_Filter</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_SortCriteria</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_Index</name><dataType>ui4</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_Count</name><dataType>ui4</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_UpdateID</name><dataType>ui4</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>SearchCapabilities</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>SortCapabilities</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="yes"><name>SystemUpdateID</name><dataType>ui4</dataType></stateVariable>
  </serviceStateTable>
</scpd>`

const CM_SCPD = `<?xml version="1.0" encoding="utf-8"?>
<scpd xmlns="urn:schemas-upnp-org:service-1-0">
  <specVersion><major>1</major><minor>0</minor></specVersion>
  <actionList>
    <action><name>GetProtocolInfo</name><argumentList>
      <argument><name>Source</name><direction>out</direction><relatedStateVariable>SourceProtocolInfo</relatedStateVariable></argument>
      <argument><name>Sink</name><direction>out</direction><relatedStateVariable>SinkProtocolInfo</relatedStateVariable></argument>
    </argumentList></action>
    <action><name>GetCurrentConnectionIDs</name><argumentList>
      <argument><name>ConnectionIDs</name><direction>out</direction><relatedStateVariable>CurrentConnectionIDs</relatedStateVariable></argument>
    </argumentList></action>
    <action><name>GetCurrentConnectionInfo</name><argumentList>
      <argument><name>ConnectionID</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_ConnectionID</relatedStateVariable></argument>
      <argument><name>RcsID</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_RcsID</relatedStateVariable></argument>
      <argument><name>AVTransportID</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_AVTransportID</relatedStateVariable></argument>
      <argument><name>ProtocolInfo</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_ProtocolInfo</relatedStateVariable></argument>
      <argument><name>PeerConnectionManager</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_ConnectionManager</relatedStateVariable></argument>
      <argument><name>PeerConnectionID</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_ConnectionID</relatedStateVariable></argument>
      <argument><name>Direction</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Direction</relatedStateVariable></argument>
      <argument><name>Status</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_ConnectionStatus</relatedStateVariable></argument>
    </argumentList></action>
  </actionList>
  <serviceStateTable>
    <stateVariable sendEvents="yes"><name>SourceProtocolInfo</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="yes"><name>SinkProtocolInfo</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="yes"><name>CurrentConnectionIDs</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_ConnectionStatus</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_ConnectionManager</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_Direction</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_ProtocolInfo</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_ConnectionID</name><dataType>i4</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_AVTransportID</name><dataType>i4</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_RcsID</name><dataType>i4</dataType></stateVariable>
  </serviceStateTable>
</scpd>`

const SOURCE_PROTOCOLS = [
  'video/mp4', 'video/x-matroska', 'video/x-msvideo', 'video/quicktime', 'video/mpeg',
  'video/mp2t', 'video/webm', 'video/x-ms-wmv', 'video/x-flv', 'image/jpeg', 'text/srt',
]
  .map((m) => `http-get:*:${m}:*`)
  .join(',')

// -------------------------------------------------------------------- SOAP

function soapArg(body: string, name: string): string | undefined {
  const raw = new RegExp(`<(?:\\w+:)?${name}[^>]*>([\\s\\S]*?)</(?:\\w+:)?${name}>`, 'i').exec(body)?.[1]
  return raw?.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').trim()
}

function envelope(action: string, service: string, inner: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
<s:Body><u:${action}Response xmlns:u="${service}">${inner}</u:${action}Response></s:Body>
</s:Envelope>`
}

function fault(code: number, description: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
<s:Body><s:Fault><faultcode>s:Client</faultcode><faultstring>UPnPError</faultstring>
<detail><UPnPError xmlns="urn:schemas-upnp-org:control-1-0"><errorCode>${code}</errorCode><errorDescription>${xml(description)}</errorDescription></UPnPError></detail>
</s:Fault></s:Body></s:Envelope>`
}

function sendXml(reply: FastifyReply, body: string, status = 200): FastifyReply {
  return reply
    .code(status)
    .header('Content-Type', 'text/xml; charset="utf-8"')
    .header('EXT', '')
    .header('Server', SERVER_HEADER)
    .send(body)
}

function actionName(request: FastifyRequest): string {
  // SOAPACTION: "urn:schemas-upnp-org:service:ContentDirectory:1#Browse"
  const header = String(request.headers.soapaction ?? '')
  return header.replace(/"/g, '').split('#').pop() ?? ''
}

// ------------------------------------------------------------------ routes

export function registerDlnaRoutes(app: FastifyInstance, uuid: string): void {
  app.get('/dlna/device.xml', async (request, reply) => sendXml(reply, deviceXml(uuid, baseUrl(request))))
  app.get('/dlna/cd.xml', async (_request, reply) => sendXml(reply, CD_SCPD))
  app.get('/dlna/cm.xml', async (_request, reply) => sendXml(reply, CM_SCPD))

  app.post('/dlna/cd/control', async (request, reply) => {
    const body = typeof request.body === 'string' ? request.body : ''
    const action = actionName(request)

    switch (action) {
      case 'Browse': {
        const objectId = soapArg(body, 'ObjectID') ?? '0'
        const flag = soapArg(body, 'BrowseFlag') ?? 'BrowseDirectChildren'
        const start = Number(soapArg(body, 'StartingIndex') ?? 0) || 0
        const count = Number(soapArg(body, 'RequestedCount') ?? 0) || 0

        const result = await browse(objectId, flag, start, count, baseUrl(request))
        if (!result) return sendXml(reply, fault(701, 'No such object'), 500)

        request.log.info({ objectId, flag, start, count, returned: result.returned }, 'dlna browse')
        return sendXml(
          reply,
          envelope('Browse', CD_SERVICE,
            `<Result>${xml(result.didl)}</Result>` +
            `<NumberReturned>${result.returned}</NumberReturned>` +
            `<TotalMatches>${result.total}</TotalMatches>` +
            `<UpdateID>1</UpdateID>`),
        )
      }
      case 'GetSearchCapabilities':
        return sendXml(reply, envelope(action, CD_SERVICE, '<SearchCaps></SearchCaps>'))
      case 'GetSortCapabilities':
        return sendXml(reply, envelope(action, CD_SERVICE, '<SortCaps></SortCaps>'))
      case 'GetSystemUpdateID':
        return sendXml(reply, envelope(action, CD_SERVICE, '<Id>1</Id>'))
      default:
        return sendXml(reply, fault(401, 'Invalid Action'), 500)
    }
  })

  app.post('/dlna/cm/control', async (request, reply) => {
    const action = actionName(request)
    switch (action) {
      case 'GetProtocolInfo':
        return sendXml(reply, envelope(action, CM_SERVICE, `<Source>${xml(SOURCE_PROTOCOLS)}</Source><Sink></Sink>`))
      case 'GetCurrentConnectionIDs':
        return sendXml(reply, envelope(action, CM_SERVICE, '<ConnectionIDs>0</ConnectionIDs>'))
      case 'GetCurrentConnectionInfo':
        return sendXml(reply, envelope(action, CM_SERVICE,
          '<RcsID>-1</RcsID><AVTransportID>-1</AVTransportID><ProtocolInfo></ProtocolInfo>' +
          '<PeerConnectionManager></PeerConnectionManager><PeerConnectionID>-1</PeerConnectionID>' +
          '<Direction>Output</Direction><Status>OK</Status>'))
      default:
        return sendXml(reply, fault(401, 'Invalid Action'), 500)
    }
  })

  // Eventing: subscriptions are acknowledged so control points that insist on
  // one proceed, but no notifications are ever sent -- the tree is static
  // from the TV's point of view within a session.
  const subscribe = async (request: FastifyRequest, reply: FastifyReply) => {
    const sid = String(request.headers.sid ?? `uuid:${uuid}-sub`)
    return reply
      .code(200)
      .header('SID', sid)
      .header('TIMEOUT', 'Second-1800')
      .header('Server', SERVER_HEADER)
      .send()
  }
  for (const url of ['/dlna/cd/event', '/dlna/cm/event']) {
    app.route({ method: 'SUBSCRIBE' as never, url, handler: subscribe })
    app.route({ method: 'UNSUBSCRIBE' as never, url, handler: async (_r, reply) => reply.code(200).send() })
  }
}
